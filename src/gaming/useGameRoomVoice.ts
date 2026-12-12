// @LOCKED-CORE: DO NOT MODIFY EXISTING LOGIC OR LAYOUT
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Real-Time WebRTC Voice Hook for `game_rooms/{roomCode}`
 * - Requests crystal-clear microphone constraints (`echoCancellation`, `noiseSuppression`,
 *   `autoGainControl`, `sampleRate: 48000`) when unmuted.
 * - Filters outgoing & incoming voice through High-Pass + Low-Shelf + Presence +
 *   DynamicsCompressorNode for studio-clear voice and zero feedback.
 * - Links Speaker Mute/Unmute cleanly with `soundFx.muted` without impacting the peer's mic.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { soundFx } from '../utils/soundFx';
import {
  GameRoomVoicePeer,
  GameRoomVoiceSignal,
  removeGameRoomVoicePeer,
  sanitizeVoicePeerId,
  sendGameRoomVoiceSignal,
  subscribeGameRoomVoicePeers,
  subscribeGameRoomVoiceSignals,
  upsertGameRoomVoicePeer,
} from './roomCommsService';
import { GamingActor } from './types';

const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

interface RemoteVoicePipeline {
  streamId: string;
  gainNode: GainNode;
  disconnect: () => void;
}

export interface UseGameRoomVoiceResult {
  isMicEnabled: boolean;
  isConnectingMic: boolean;
  isSpeaking: boolean;
  isSpeakerEnabled: boolean;
  voicePeers: GameRoomVoicePeer[];
  voiceError: string | null;
  toggleMic: () => Promise<void>;
  toggleSpeaker: () => void;
  clearVoiceError: () => void;
}

export function useGameRoomVoice(params: {
  roomCode?: string | null;
  actor: GamingActor;
  localRole?: 'P1' | 'P2';
  enabled?: boolean;
}): UseGameRoomVoiceResult {
  const { roomCode, actor, localRole, enabled = true } = params;
  const localPeerId = sanitizeVoicePeerId(actor.uid);

  const [isMicEnabled, setIsMicEnabled] = useState(false);
  const [isConnectingMic, setIsConnectingMic] = useState(false);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [isSpeakerEnabled, setIsSpeakerEnabled] = useState(() => !soundFx.muted);
  const [voicePeers, setVoicePeers] = useState<GameRoomVoicePeer[]>([]);
  const [voiceError, setVoiceError] = useState<string | null>(null);

  const isMicRef = useRef(isMicEnabled);
  const isSpeakerRef = useRef(isSpeakerEnabled);
  const isSpeakingRef = useRef(isSpeaking);
  const isConnectingMicRef = useRef(false);
  const localRoleRef = useRef(localRole);
  localRoleRef.current = localRole;

  const audioCtxRef = useRef<AudioContext | null>(null);
  const rawMicStreamRef = useRef<MediaStream | null>(null);
  const processedMicStreamRef = useRef<MediaStream | null>(null);
  const outgoingCleanupRef = useRef<(() => void) | null>(null);
  const meterTimerRef = useRef<number | null>(null);

  const pcsRef = useRef<Map<string, RTCPeerConnection>>(new Map());
  const pendingIceRef = useRef<Map<string, RTCIceCandidateInit[]>>(new Map());
  const remoteElsRef = useRef<Map<string, HTMLAudioElement>>(new Map());
  const remoteStreamsRef = useRef<Map<string, MediaStream>>(new Map());
  const remotePipelinesRef = useRef<Map<string, RemoteVoicePipeline>>(new Map());
  const activeRoomRef = useRef<string>('');

  useEffect(() => {
    isMicRef.current = isMicEnabled;
  }, [isMicEnabled]);

  useEffect(() => {
    isSpeakerRef.current = isSpeakerEnabled;
  }, [isSpeakerEnabled]);

  const ensureAudioContext = useCallback((): AudioContext | null => {
    if (typeof window === 'undefined') return null;
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
    if (!AudioCtx) return null;
    if (!audioCtxRef.current || audioCtxRef.current.state === 'closed') {
      try {
        audioCtxRef.current = new AudioCtx();
      } catch {
        return null;
      }
    }
    if (audioCtxRef.current.state === 'suspended') {
      audioCtxRef.current.resume().catch(() => {});
    }
    return audioCtxRef.current;
  }, []);

  // Unlock suspended AudioContext cleanly on next pointer/keyboard gesture
  useEffect(() => {
    const resume = () => {
      if (audioCtxRef.current?.state === 'suspended') {
        audioCtxRef.current.resume().catch(() => {});
      }
    };
    window.addEventListener('pointerdown', resume, { passive: true });
    window.addEventListener('keydown', resume, { passive: true });
    return () => {
      window.removeEventListener('pointerdown', resume);
      window.removeEventListener('keydown', resume);
    };
  }, []);

  const syncRemoteSpeakerGain = useCallback((speakerOn: boolean) => {
    const ctx = audioCtxRef.current;
    remotePipelinesRef.current.forEach((p) => {
      const target = speakerOn ? 0.92 : 0;
      try {
        if (ctx && ctx.state === 'running') {
          p.gainNode.gain.setTargetAtTime(target, ctx.currentTime, 0.015);
        } else {
          p.gainNode.gain.value = target;
        }
      } catch {
        p.gainNode.gain.value = target;
      }
    });

    remoteElsRef.current.forEach((el, peerId) => {
      if (remotePipelinesRef.current.has(peerId)) {
        el.muted = true;
        el.volume = 0;
      } else {
        el.muted = !speakerOn;
        el.volume = speakerOn ? 0.92 : 0;
        if (speakerOn && el.paused && el.srcObject) {
          el.play().catch(() => {});
        }
      }
    });

    remoteStreamsRef.current.forEach((stream) => {
      stream.getAudioTracks().forEach((track) => {
        track.enabled = speakerOn;
      });
    });
  }, []);

  useEffect(() => {
    const on = !soundFx.muted;
    isSpeakerRef.current = on;
    setIsSpeakerEnabled(on);
    syncRemoteSpeakerGain(on);
  }, [roomCode, syncRemoteSpeakerGain]);

  const stopOutgoingAudio = useCallback(() => {
    if (meterTimerRef.current !== null) {
      window.clearInterval(meterTimerRef.current);
      meterTimerRef.current = null;
    }
    if (outgoingCleanupRef.current) {
      try {
        outgoingCleanupRef.current();
      } catch {}
      outgoingCleanupRef.current = null;
    }
    if (processedMicStreamRef.current) {
      processedMicStreamRef.current.getTracks().forEach((t) => t.stop());
      processedMicStreamRef.current = null;
    }
    if (rawMicStreamRef.current) {
      rawMicStreamRef.current.getTracks().forEach((t) => t.stop());
      rawMicStreamRef.current = null;
    }
    if (isSpeakingRef.current) {
      isSpeakingRef.current = false;
      setIsSpeaking(false);
    }
    pcsRef.current.forEach((pc) => {
      if (pc.connectionState === 'closed' || pc.signalingState === 'closed') return;
      pc.getSenders().forEach((s) => {
        if (s.track?.kind === 'audio') {
          s.replaceTrack(null).catch(() => {});
        }
      });
    });
  }, []);

  const buildCleanMicStream = useCallback(
    (rawStream: MediaStream): MediaStream => {
      const ctx = ensureAudioContext();
      if (!ctx || typeof ctx.createMediaStreamDestination !== 'function') {
        processedMicStreamRef.current = rawStream;
        return rawStream;
      }
      try {
        const source = ctx.createMediaStreamSource(rawStream);

        const highPass = ctx.createBiquadFilter();
        highPass.type = 'highpass';
        highPass.frequency.value = 100;
        highPass.Q.value = 0.8;

        const lowShelf = ctx.createBiquadFilter();
        lowShelf.type = 'lowshelf';
        lowShelf.frequency.value = 220;
        lowShelf.gain.value = -2.2;

        const presence = ctx.createBiquadFilter();
        presence.type = 'peaking';
        presence.frequency.value = 2400;
        presence.Q.value = 1.0;
        presence.gain.value = 1.5;

        const lowPass = ctx.createBiquadFilter();
        lowPass.type = 'lowpass';
        lowPass.frequency.value = 7200;
        lowPass.Q.value = 0.7;

        const compressor = ctx.createDynamicsCompressor();
        compressor.threshold.value = -24;
        compressor.knee.value = 18;
        compressor.ratio.value = 3.5;
        compressor.attack.value = 0.004;
        compressor.release.value = 0.16;

        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;

        const dest = ctx.createMediaStreamDestination();

        source.connect(highPass);
        highPass.connect(lowShelf);
        lowShelf.connect(presence);
        presence.connect(lowPass);
        lowPass.connect(compressor);
        compressor.connect(analyser);
        compressor.connect(dest);

        const freqData = new Uint8Array(analyser.frequencyBinCount);
        meterTimerRef.current = window.setInterval(() => {
          analyser.getByteFrequencyData(freqData);
          let sum = 0;
          for (let i = 0; i < freqData.length; i++) sum += freqData[i];
          const speaking = sum / freqData.length > 9;
          if (speaking !== isSpeakingRef.current) {
            isSpeakingRef.current = speaking;
            setIsSpeaking(speaking);
          }
        }, 70);

        outgoingCleanupRef.current = () => {
          try {
            source.disconnect();
            highPass.disconnect();
            lowShelf.disconnect();
            presence.disconnect();
            lowPass.disconnect();
            compressor.disconnect();
            analyser.disconnect();
            dest.disconnect();
          } catch {}
        };

        processedMicStreamRef.current = dest.stream;
        return dest.stream;
      } catch {
        processedMicStreamRef.current = rawStream;
        return rawStream;
      }
    },
    [ensureAudioContext]
  );

  const teardownRemotePipeline = useCallback((peerId: string) => {
    const existing = remotePipelinesRef.current.get(peerId);
    if (existing) {
      try {
        existing.disconnect();
      } catch {}
      remotePipelinesRef.current.delete(peerId);
    }
  }, []);

  const attachRemoteStream = useCallback(
    (peerId: string, remoteStream: MediaStream) => {
      const speakerOn = isSpeakerRef.current;
      remoteStreamsRef.current.set(peerId, remoteStream);
      remoteStream.getAudioTracks().forEach((t) => {
        t.enabled = speakerOn;
      });

      let audioEl = remoteElsRef.current.get(peerId);
      if (!audioEl) {
        audioEl = document.createElement('audio');
        audioEl.autoplay = true;
        audioEl.setAttribute('playsinline', 'true');
        remoteElsRef.current.set(peerId, audioEl);
      }
      if (audioEl.srcObject !== remoteStream) {
        audioEl.srcObject = remoteStream;
      }

      const existing = remotePipelinesRef.current.get(peerId);
      if (existing && existing.streamId === remoteStream.id) {
        syncRemoteSpeakerGain(speakerOn);
        return;
      }

      teardownRemotePipeline(peerId);

      const ctx = ensureAudioContext();
      if (ctx) {
        try {
          const source = ctx.createMediaStreamSource(remoteStream);

          const highPass = ctx.createBiquadFilter();
          highPass.type = 'highpass';
          highPass.frequency.value = 100;
          highPass.Q.value = 0.8;

          const lowShelf = ctx.createBiquadFilter();
          lowShelf.type = 'lowshelf';
          lowShelf.frequency.value = 210;
          lowShelf.gain.value = -2.0;

          const presence = ctx.createBiquadFilter();
          presence.type = 'peaking';
          presence.frequency.value = 2500;
          presence.Q.value = 1.0;
          presence.gain.value = 1.5;

          const lowPass = ctx.createBiquadFilter();
          lowPass.type = 'lowpass';
          lowPass.frequency.value = 7500;
          lowPass.Q.value = 0.7;

          const compressor = ctx.createDynamicsCompressor();
          compressor.threshold.value = -22;
          compressor.knee.value = 16;
          compressor.ratio.value = 3.5;
          compressor.attack.value = 0.004;
          compressor.release.value = 0.18;

          const gainNode = ctx.createGain();
          gainNode.gain.value = speakerOn ? 0.92 : 0;

          source.connect(highPass);
          highPass.connect(lowShelf);
          lowShelf.connect(presence);
          presence.connect(lowPass);
          lowPass.connect(compressor);
          compressor.connect(gainNode);
          gainNode.connect(ctx.destination);

          remotePipelinesRef.current.set(peerId, {
            streamId: remoteStream.id,
            gainNode,
            disconnect: () => {
              source.disconnect();
              highPass.disconnect();
              lowShelf.disconnect();
              presence.disconnect();
              lowPass.disconnect();
              compressor.disconnect();
              gainNode.disconnect();
            },
          });

          // Mute hidden DOM <audio> jitter-buffer anchor while Web Audio handles filtered output
          audioEl.muted = true;
          audioEl.volume = 0;
          audioEl.play().catch(() => {});
          return;
        } catch {
          teardownRemotePipeline(peerId);
        }
      }

      audioEl.muted = !speakerOn;
      audioEl.volume = speakerOn ? 0.92 : 0;
      audioEl.play().catch(() => {});
    },
    [ensureAudioContext, syncRemoteSpeakerGain, teardownRemotePipeline]
  );

  const closePeer = useCallback(
    (peerId: string) => {
      teardownRemotePipeline(peerId);
      remoteStreamsRef.current.delete(peerId);
      pendingIceRef.current.delete(peerId);

      const pc = pcsRef.current.get(peerId);
      if (pc) {
        try {
          pc.onicecandidate = null;
          pc.ontrack = null;
          pc.onconnectionstatechange = null;
          pc.close();
        } catch {}
        pcsRef.current.delete(peerId);
      }

      const audioEl = remoteElsRef.current.get(peerId);
      if (audioEl) {
        try {
          audioEl.pause();
          audioEl.srcObject = null;
        } catch {}
        remoteElsRef.current.delete(peerId);
      }
    },
    [teardownRemotePipeline]
  );

  const cleanupAllPeers = useCallback(() => {
    Array.from(pcsRef.current.keys()).forEach((id) => closePeer(id));
  }, [closePeer]);

  const getOrCreatePeer = useCallback(
    (targetPeerId: string, currentCode: string): RTCPeerConnection | null => {
      if (typeof RTCPeerConnection === 'undefined') return null;
      const targetId = sanitizeVoicePeerId(targetPeerId);
      const existing = pcsRef.current.get(targetId);
      if (existing && existing.signalingState !== 'closed') return existing;

      const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });

      const outgoing = processedMicStreamRef.current || rawMicStreamRef.current;
      if (outgoing && outgoing.getAudioTracks().length > 0) {
        outgoing.getAudioTracks().forEach((t) => pc.addTrack(t, outgoing));
      } else {
        try {
          pc.addTransceiver('audio', { direction: 'sendrecv' });
        } catch {}
      }

      pc.onicecandidate = (e) => {
        if (e.candidate) {
          void sendGameRoomVoiceSignal(currentCode, {
            fromId: localPeerId,
            toId: targetId,
            signalType: 'candidate',
            candidate: e.candidate.candidate,
            sdpMid: e.candidate.sdpMid ?? undefined,
            sdpMLineIndex: e.candidate.sdpMLineIndex ?? undefined,
          });
        }
      };

      pc.ontrack = (e) => {
        const stream = e.streams[0] || new MediaStream([e.track]);
        attachRemoteStream(targetId, stream);
      };

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          closePeer(targetId);
        }
      };

      pcsRef.current.set(targetId, pc);
      return pc;
    },
    [attachRemoteStream, closePeer, localPeerId]
  );

  const sendOffer = useCallback(
    async (targetPeerId: string, currentCode: string) => {
      const targetId = sanitizeVoicePeerId(targetPeerId);
      const pc = getOrCreatePeer(targetId, currentCode);
      if (!pc || pc.signalingState !== 'stable') return;
      try {
        const offer = await pc.createOffer({ offerToReceiveAudio: true });
        await pc.setLocalDescription(offer);
        if (offer.sdp) {
          await sendGameRoomVoiceSignal(currentCode, {
            fromId: localPeerId,
            toId: targetId,
            signalType: 'offer',
            sdp: offer.sdp,
          });
        }
      } catch {}
    },
    [getOrCreatePeer, localPeerId]
  );

  // Sync voice presence & WebRTC signaling for active room
  useEffect(() => {
    const cleanCode = String(roomCode || '').trim();
    if (!enabled || !cleanCode) {
      activeRoomRef.current = '';
      setVoicePeers([]);
      cleanupAllPeers();
      return;
    }

    activeRoomRef.current = cleanCode;

    void upsertGameRoomVoicePeer(cleanCode, {
      peerId: localPeerId,
      uid: actor.uid,
      name: actor.name,
      avatar: actor.avatar,
      micEnabled: isMicRef.current,
    });

    const unsubPeers = subscribeGameRoomVoicePeers(cleanCode, (peers) => {
      setVoicePeers(peers);
      const remoteIds = new Set(
        peers
          .filter((p) => sanitizeVoicePeerId(p.peerId) !== localPeerId)
          .map((p) => sanitizeVoicePeerId(p.peerId))
      );

      Array.from(pcsRef.current.keys()).forEach((existingId) => {
        if (!remoteIds.has(existingId)) closePeer(existingId);
      });

      remoteIds.forEach((remoteId) => {
        const shouldInitiate =
          localRoleRef.current === 'P1'
            ? true
            : localRoleRef.current === 'P2'
            ? false
            : localPeerId < remoteId;
        if (!pcsRef.current.has(remoteId) && shouldInitiate) {
          void sendOffer(remoteId, cleanCode);
        }
      });
    });

    const unsubSignals = subscribeGameRoomVoiceSignals(
      cleanCode,
      localPeerId,
      async (sig: GameRoomVoiceSignal) => {
        const fromId = sanitizeVoicePeerId(sig.fromId || '');
        if (!fromId || fromId === localPeerId) return;

        if (sig.signalType === 'hangup') {
          closePeer(fromId);
          return;
        }

        const pc = getOrCreatePeer(fromId, cleanCode);
        if (!pc) return;

        try {
          if (sig.signalType === 'offer' && sig.sdp) {
            await pc.setRemoteDescription(new RTCSessionDescription({ type: 'offer', sdp: sig.sdp }));
            const buffered = pendingIceRef.current.get(fromId) || [];
            for (const c of buffered) {
              await pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {});
            }
            pendingIceRef.current.delete(fromId);

            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            if (answer.sdp) {
              await sendGameRoomVoiceSignal(cleanCode, {
                fromId: localPeerId,
                toId: fromId,
                signalType: 'answer',
                sdp: answer.sdp,
              });
            }
          } else if (sig.signalType === 'answer' && sig.sdp) {
            if (pc.signalingState !== 'stable') {
              await pc.setRemoteDescription(
                new RTCSessionDescription({ type: 'answer', sdp: sig.sdp })
              );
              const buffered = pendingIceRef.current.get(fromId) || [];
              for (const c of buffered) {
                await pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {});
              }
              pendingIceRef.current.delete(fromId);
            }
          } else if (sig.signalType === 'candidate' && sig.candidate) {
            const ice: RTCIceCandidateInit = {
              candidate: sig.candidate,
              sdpMid: sig.sdpMid ?? null,
              sdpMLineIndex: sig.sdpMLineIndex ?? null,
            };
            if (pc.remoteDescription?.type) {
              await pc.addIceCandidate(new RTCIceCandidate(ice)).catch(() => {});
            } else {
              const q = pendingIceRef.current.get(fromId) || [];
              q.push(ice);
              pendingIceRef.current.set(fromId, q);
            }
          }
        } catch {}
      }
    );

    return () => {
      unsubPeers();
      unsubSignals();
      void removeGameRoomVoicePeer(cleanCode, localPeerId);
      stopOutgoingAudio();
      setIsMicEnabled(false);
      setIsConnectingMic(false);
      cleanupAllPeers();
    };
  }, [
    actor.avatar,
    actor.name,
    actor.uid,
    cleanupAllPeers,
    closePeer,
    enabled,
    getOrCreatePeer,
    localPeerId,
    roomCode,
    sendOffer,
    stopOutgoingAudio,
  ]);

  useEffect(() => {
    return () => {
      stopOutgoingAudio();
      cleanupAllPeers();
      if (audioCtxRef.current && audioCtxRef.current.state !== 'closed') {
        audioCtxRef.current.close().catch(() => {});
        audioCtxRef.current = null;
      }
    };
  }, [cleanupAllPeers, stopOutgoingAudio]);

  const toggleMic = useCallback(async () => {
    setVoiceError(null);
    ensureAudioContext();
    if (isConnectingMicRef.current) return;

    const currentCode = activeRoomRef.current;

    if (isMicRef.current) {
      stopOutgoingAudio();
      setIsMicEnabled(false);
      if (currentCode) {
        void upsertGameRoomVoicePeer(currentCode, {
          peerId: localPeerId,
          uid: actor.uid,
          name: actor.name,
          avatar: actor.avatar,
          micEnabled: false,
        });
      }
      return;
    }

    isConnectingMicRef.current = true;
    setIsConnectingMic(true);
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('Microphone is not supported in this browser.');
      }
      stopOutgoingAudio();
      const rawStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          sampleRate: 48000,
          channelCount: 1,
        },
        video: false,
      });

      rawMicStreamRef.current = rawStream;
      const cleanStream = buildCleanMicStream(rawStream);
      setIsMicEnabled(true);

      const audioTrack = cleanStream.getAudioTracks()[0] || rawStream.getAudioTracks()[0];
      if (audioTrack) {
        pcsRef.current.forEach((pc, remoteId) => {
          if (pc.connectionState === 'closed' || pc.signalingState === 'closed') return;
          const sender = pc.getSenders().find((s) => s.track?.kind === 'audio' || !s.track);
          if (sender) {
            if (sender.track !== audioTrack) {
              sender.replaceTrack(audioTrack).catch(() => {});
            }
            const trans = pc.getTransceivers().find((t) => t.sender === sender);
            if (
              trans &&
              trans.currentDirection !== 'sendrecv' &&
              trans.currentDirection !== 'sendonly'
            ) {
              try {
                trans.direction = 'sendrecv';
              } catch {}
              if (currentCode && pc.signalingState === 'stable') {
                void sendOffer(remoteId, currentCode);
              }
            }
          } else {
            pc.addTrack(audioTrack, cleanStream);
            if (currentCode && pc.signalingState === 'stable') {
              void sendOffer(remoteId, currentCode);
            }
          }
        });
      }

      if (currentCode) {
        void upsertGameRoomVoicePeer(currentCode, {
          peerId: localPeerId,
          uid: actor.uid,
          name: actor.name,
          avatar: actor.avatar,
          micEnabled: true,
        });
      }
    } catch (err: any) {
      stopOutgoingAudio();
      setIsMicEnabled(false);
      setVoiceError(
        err?.name === 'NotAllowedError'
          ? 'Microphone permission denied. Allow mic access in browser settings.'
          : err?.message || 'Unable to access microphone.'
      );
    } finally {
      isConnectingMicRef.current = false;
      setIsConnectingMic(false);
    }
  }, [
    actor.avatar,
    actor.name,
    actor.uid,
    buildCleanMicStream,
    ensureAudioContext,
    localPeerId,
    sendOffer,
    stopOutgoingAudio,
  ]);

  const toggleSpeaker = useCallback(() => {
    ensureAudioContext();
    setIsSpeakerEnabled((prev) => {
      const next = !prev;
      isSpeakerRef.current = next;
      soundFx.muted = !next;
      syncRemoteSpeakerGain(next);
      return next;
    });
  }, [ensureAudioContext, syncRemoteSpeakerGain]);

  const clearVoiceError = useCallback(() => {
    setVoiceError(null);
  }, []);

  return {
    isMicEnabled,
    isConnectingMic,
    isSpeaking,
    isSpeakerEnabled,
    voicePeers,
    voiceError,
    toggleMic,
    toggleSpeaker,
    clearVoiceError,
  };
}
