/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Real-Time WebRTC In-Game Voice Chat Hook with Firebase Firestore Signaling
 * Supports live Mic (Mute/Unmute), Speaker (Audio On/Off), Web Audio API noise reduction
 * (high-pass rumble filter, low-pass hiss trim, speech compressor, gain balance),
 * speaking level detection, and automatic peer-to-peer RTCPeerConnection audio channels.
 */

import { useState, useEffect, useRef, useCallback } from 'react';
import {
  upsertFirestoreVoicePeer,
  removeFirestoreVoicePeer,
  subscribeToFirestoreVoicePeers,
  sendFirestoreVoiceSignal,
  subscribeToFirestoreVoiceSignals,
  FirestoreVoicePeer,
  FirestoreVoiceSignal,
} from '../lib/firebase';

const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

const VOICE_HIGHPASS_HZ = 120;
const OUTGOING_LOWPASS_HZ = 6500;
const INCOMING_LOWPASS_HZ = 6500;
const SMART_GATE_RMS_THRESHOLD = 0.032;
const SMART_GATE_HOLD_MS = 240;

function sanitizePeerId(raw: string): string {
  const cleaned = (raw || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 72);
  return cleaned.length >= 3 ? cleaned : `peer_${cleaned || '000'}`;
}

interface RemoteAudioPipeline {
  streamId: string;
  gainNode: GainNode;
  analyser: AnalyserNode;
  disconnect: () => void;
}

export interface UseRoomVoiceChatOptions {
  roomCode?: string;
  localPlayer: { id: string; name: string; avatar: string };
  localRole?: 'P1' | 'P2';
  enabled?: boolean;
  isHostMutedMic?: boolean;
  hostMutedVoiceIds?: string[];
}

export interface RoomVoiceChatState {
  isMicEnabled: boolean;
  isSpeakerEnabled: boolean;
  isConnectingMic: boolean;
  isSpeaking: boolean;
  isPushToTalk: boolean;
  isPttPressed: boolean;
  isSpeakerDuckingActive: boolean;
  isHostMutedMic: boolean;
  voiceError: string | null;
  voicePeers: FirestoreVoicePeer[];
  connectedAudioCount: number;
  toggleMic: () => Promise<void>;
  toggleSpeaker: () => void;
  togglePushToTalk: () => void;
  setPttPressed: (pressed: boolean) => void;
  clearVoiceError: () => void;
  sendDataChannelMessage: (payload: unknown) => void;
  subscribeDataChannel: (listener: (data: any, fromPeerId: string) => void) => () => void;
}

export function useRoomVoiceChat({
  roomCode,
  localPlayer,
  localRole,
  enabled = true,
  isHostMutedMic = false,
  hostMutedVoiceIds = [],
}: UseRoomVoiceChatOptions): RoomVoiceChatState {
  const [isMicEnabled, setIsMicEnabled] = useState(false);
  const [isSpeakerEnabled, setIsSpeakerEnabled] = useState(true);
  const [isConnectingMic, setIsConnectingMic] = useState(false);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [isPushToTalk, setIsPushToTalk] = useState(false);
  const [isPttPressed, setIsPttPressedState] = useState(false);
  const [isSpeakerDuckingActive, setIsSpeakerDuckingActive] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [voicePeers, setVoicePeers] = useState<FirestoreVoicePeer[]>([]);
  const [connectedAudioCount, setConnectedAudioCount] = useState(0);

  const localPeerId = sanitizePeerId(localPlayer.id);
  const localRoleRef = useRef<'P1' | 'P2' | undefined>(localRole);
  localRoleRef.current = localRole;
  const isMicRef = useRef(isMicEnabled);
  const isSpeakerRef = useRef(isSpeakerEnabled);
  const isPushToTalkRef = useRef(isPushToTalk);
  const isPttPressedRef = useRef(isPttPressed);
  const isSpeakerDuckingRef = useRef(isSpeakerDuckingActive);
  const isSpeakingRef = useRef(isSpeaking);
  const speakerActivityUntilRef = useRef(0);
  const outgoingGainNodeRef = useRef<GainNode | null>(null);
  const hostMutedVoiceSetRef = useRef<Set<string>>(
    new Set(hostMutedVoiceIds.flatMap((id) => [id, sanitizePeerId(id)]))
  );

  // Raw hardware mic stream vs. Web Audio noise-filtered outgoing stream
  const rawMicStreamRef = useRef<MediaStream | null>(null);
  const outgoingProcessedStreamRef = useRef<MediaStream | null>(null);
  const outgoingAudioCleanupRef = useRef<(() => void) | null>(null);

  const peerConnectionsRef = useRef<Map<string, RTCPeerConnection>>(new Map());
  const dataChannelsRef = useRef<Map<string, RTCDataChannel>>(new Map());
  const dataChannelListenersRef = useRef<Set<(data: any, fromPeerId: string) => void>>(new Set());
  const pendingIceRef = useRef<Map<string, RTCIceCandidateInit[]>>(new Map());
  const remoteAudioElsRef = useRef<Map<string, HTMLAudioElement>>(new Map());
  const remoteStreamsRef = useRef<Map<string, MediaStream>>(new Map());
  const remotePipelinesRef = useRef<Map<string, RemoteAudioPipeline>>(new Map());

  const sharedAudioCtxRef = useRef<AudioContext | null>(null);
  const meterTimerRef = useRef<number | null>(null);
  const activeRoomRef = useRef<string | undefined>(undefined);
  const isConnectingMicRef = useRef(false);

  useEffect(() => {
    isMicRef.current = isMicEnabled;
  }, [isMicEnabled]);

  useEffect(() => {
    isPushToTalkRef.current = isPushToTalk;
  }, [isPushToTalk]);

  useEffect(() => {
    isPttPressedRef.current = isPttPressed;
  }, [isPttPressed]);

  const ensureAudioContext = useCallback((): AudioContext | null => {
    if (typeof window === 'undefined') return null;
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
    if (!AudioCtx) return null;

    if (!sharedAudioCtxRef.current || sharedAudioCtxRef.current.state === 'closed') {
      try {
        sharedAudioCtxRef.current = new AudioCtx();
      } catch {
        return null;
      }
    }

    const ctx = sharedAudioCtxRef.current;
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
    return ctx;
  }, []);

  // Unlock suspended AudioContext cleanly on the next user interaction if needed
  useEffect(() => {
    const resumeCtx = () => {
      const ctx = sharedAudioCtxRef.current;
      if (ctx && ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
    };
    window.addEventListener('pointerdown', resumeCtx, { passive: true });
    window.addEventListener('keydown', resumeCtx, { passive: true });
    return () => {
      window.removeEventListener('pointerdown', resumeCtx);
      window.removeEventListener('keydown', resumeCtx);
    };
  }, []);

  const syncRemoteAudioMuteStates = useCallback(
    (speakerOn: boolean, mutedIds: Set<string>) => {
      const ctx = sharedAudioCtxRef.current;
      if (speakerOn && ctx && ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }

      remotePipelinesRef.current.forEach((pipeline, peerId) => {
        const effectiveMuted = !speakerOn || mutedIds.has(peerId);
        const targetGain = effectiveMuted ? 0 : 0.92;
        try {
          if (ctx && ctx.state === 'running') {
            pipeline.gainNode.gain.setTargetAtTime(targetGain, ctx.currentTime, 0.015);
          } else {
            pipeline.gainNode.gain.value = targetGain;
          }
        } catch {
          pipeline.gainNode.gain.value = targetGain;
        }
      });

      remoteAudioElsRef.current.forEach((audioEl, peerId) => {
        const hasWebAudioPipeline = remotePipelinesRef.current.has(peerId);
        if (hasWebAudioPipeline) {
          // Keep hidden <audio> element muted when Web Audio handles filtered output to prevent double audio/echo
          audioEl.muted = true;
          audioEl.volume = 0;
        } else {
          const effectiveMuted = !speakerOn || mutedIds.has(peerId);
          audioEl.muted = effectiveMuted;
          audioEl.volume = effectiveMuted ? 0 : 0.92;
          if (!effectiveMuted && audioEl.paused && audioEl.srcObject) {
            audioEl.play().catch(() => {});
          }
        }
      });

      remoteStreamsRef.current.forEach((stream, peerId) => {
        const effectiveMuted = !speakerOn || mutedIds.has(peerId);
        stream.getAudioTracks().forEach((track) => {
          track.enabled = !effectiveMuted;
        });
      });
    },
    []
  );

  useEffect(() => {
    isSpeakerRef.current = isSpeakerEnabled;
    const mutedSet = new Set(hostMutedVoiceIds.flatMap((id) => [id, sanitizePeerId(id)]));
    hostMutedVoiceSetRef.current = mutedSet;
    syncRemoteAudioMuteStates(isSpeakerEnabled, mutedSet);
  }, [isSpeakerEnabled, hostMutedVoiceIds, syncRemoteAudioMuteStates]);

  const stopOutgoingAudioProcessing = useCallback(() => {
    if (meterTimerRef.current !== null) {
      window.clearInterval(meterTimerRef.current);
      meterTimerRef.current = null;
    }
    outgoingGainNodeRef.current = null;
    if (outgoingAudioCleanupRef.current) {
      try {
        outgoingAudioCleanupRef.current();
      } catch {
        // ignore
      }
      outgoingAudioCleanupRef.current = null;
    }
    if (outgoingProcessedStreamRef.current) {
      outgoingProcessedStreamRef.current.getTracks().forEach((t) => t.stop());
      outgoingProcessedStreamRef.current = null;
    }
    if (isSpeakingRef.current) {
      isSpeakingRef.current = false;
      setIsSpeaking(false);
    }
    if (isSpeakerDuckingRef.current) {
      isSpeakerDuckingRef.current = false;
      setIsSpeakerDuckingActive(false);
    }
  }, []);

  /**
   * Routes raw microphone audio through Web Audio API noise-shaping nodes:
   * High-pass (120Hz rumble cut) -> Low-pass (6.5kHz hiss/feedback trim) ->
   * Presence peaking (+1.5dB @ 2.4kHz) -> Compressor -> Smart Gate Gain -> MediaStreamDestination.
   * Never connects to ctx.destination so local speakers cannot echo/feedback.
   */
  const createCleanOutgoingMicStream = useCallback(
    (rawStream: MediaStream): MediaStream => {
      stopOutgoingAudioProcessing();
      const ctx = ensureAudioContext();
      if (!ctx || typeof ctx.createMediaStreamDestination !== 'function') {
        outgoingProcessedStreamRef.current = rawStream;
        return rawStream;
      }

      try {
        const source = ctx.createMediaStreamSource(rawStream);

        const highPass = ctx.createBiquadFilter();
        highPass.type = 'highpass';
        highPass.frequency.value = VOICE_HIGHPASS_HZ;
        highPass.Q.value = 0.85;

        const lowPass = ctx.createBiquadFilter();
        lowPass.type = 'lowpass';
        lowPass.frequency.value = OUTGOING_LOWPASS_HZ;
        lowPass.Q.value = 0.7;

        const presence = ctx.createBiquadFilter();
        presence.type = 'peaking';
        presence.frequency.value = 2400;
        presence.Q.value = 1.0;
        presence.gain.value = 1.5;

        const compressor = ctx.createDynamicsCompressor();
        compressor.threshold.value = -24;
        compressor.knee.value = 16;
        compressor.ratio.value = 3.5;
        compressor.attack.value = 0.004;
        compressor.release.value = 0.18;

        const outGain = ctx.createGain();
        outGain.gain.value = isPushToTalkRef.current && !isPttPressedRef.current ? 0.0 : 1.0;
        outgoingGainNodeRef.current = outGain;

        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;

        const destination = ctx.createMediaStreamDestination();

        source.connect(highPass);
        highPass.connect(lowPass);
        lowPass.connect(presence);
        presence.connect(compressor);
        compressor.connect(outGain);
        outGain.connect(analyser);
        outGain.connect(destination);

        const freqData = new Uint8Array(analyser.frequencyBinCount);
        const remoteTimeBuf = new Float32Array(256);

        meterTimerRef.current = window.setInterval(() => {
          // 1. Inspect incoming speaker energy across remote peers for Smart Echo Gate
          let maxRemoteRms = 0;
          if (isSpeakerRef.current) {
            remotePipelinesRef.current.forEach((pipeline, peerId) => {
              if (hostMutedVoiceSetRef.current.has(peerId)) return;
              try {
                pipeline.analyser.getFloatTimeDomainData(remoteTimeBuf);
                let sq = 0;
                for (let i = 0; i < remoteTimeBuf.length; i++) {
                  sq += remoteTimeBuf[i] * remoteTimeBuf[i];
                }
                const rms = Math.sqrt(sq / remoteTimeBuf.length);
                if (rms > maxRemoteRms) maxRemoteRms = rms;
              } catch {
                // ignore analyser read errors
              }
            });
          }

          const nowMs = performance.now();
          if (maxRemoteRms > SMART_GATE_RMS_THRESHOLD) {
            speakerActivityUntilRef.current = nowMs + SMART_GATE_HOLD_MS;
          }
          const speakerBusy = isSpeakerRef.current && nowMs < speakerActivityUntilRef.current;

          // 2. Smoothly gate outgoing mic transmission (PTT or Smart Echo Gate)
          let targetOutGain = 1.0;
          if (isPushToTalkRef.current) {
            targetOutGain = isPttPressedRef.current ? (speakerBusy ? 0.55 : 1.0) : 0.0;
          } else if (speakerBusy) {
            targetOutGain = 0.035;
          }

          try {
            if (ctx.state === 'running') {
              outGain.gain.setTargetAtTime(targetOutGain, ctx.currentTime, 0.015);
            } else {
              outGain.gain.value = targetOutGain;
            }
          } catch {
            outGain.gain.value = targetOutGain;
          }

          const nextDucking = !isPushToTalkRef.current && speakerBusy;
          if (nextDucking !== isSpeakerDuckingRef.current) {
            isSpeakerDuckingRef.current = nextDucking;
            setIsSpeakerDuckingActive(nextDucking);
          }

          // 3. Detect local speaking status only when mic transmission is open
          analyser.getByteFrequencyData(freqData);
          let sum = 0;
          for (let i = 0; i < freqData.length; i++) sum += freqData[i];
          const avg = sum / freqData.length;
          const nextSpeaking = targetOutGain > 0.1 && avg > 10;
          if (nextSpeaking !== isSpeakingRef.current) {
            isSpeakingRef.current = nextSpeaking;
            setIsSpeaking(nextSpeaking);
          }
        }, 65);

        outgoingAudioCleanupRef.current = () => {
          try {
            source.disconnect();
            highPass.disconnect();
            lowPass.disconnect();
            presence.disconnect();
            compressor.disconnect();
            outGain.disconnect();
            analyser.disconnect();
            destination.disconnect();
          } catch {
            // ignore disconnect errors
          }
        };

        outgoingProcessedStreamRef.current = destination.stream;
        return destination.stream;
      } catch {
        outgoingProcessedStreamRef.current = rawStream;
        return rawStream;
      }
    },
    [ensureAudioContext, stopOutgoingAudioProcessing]
  );

  const stopLocalMicStream = useCallback(() => {
    stopOutgoingAudioProcessing();
    if (rawMicStreamRef.current) {
      rawMicStreamRef.current.getTracks().forEach((t) => t.stop());
      rawMicStreamRef.current = null;
    }
    peerConnectionsRef.current.forEach((pc) => {
      if (pc.connectionState === 'closed' || pc.signalingState === 'closed') return;
      pc.getSenders().forEach((sender) => {
        if (sender.track?.kind === 'audio') {
          sender.replaceTrack(null).catch(() => {});
        }
      });
    });
  }, [stopOutgoingAudioProcessing]);

  const teardownRemotePipeline = useCallback((peerId: string) => {
    const existing = remotePipelinesRef.current.get(peerId);
    if (existing) {
      try {
        existing.disconnect();
      } catch {
        // ignore
      }
      remotePipelinesRef.current.delete(peerId);
    }
  }, []);

  /**
   * Routes incoming remote peer stream through Web Audio noise filtering
   * (135Hz high-pass rumble cut, 4.8kHz low-pass hiss trim, dynamics compressor, gain balance)
   * while keeping the Chromium <audio> jitter-buffer anchor strictly muted so there is no overlap/echo.
   */
  const attachRemoteAudioPipeline = useCallback(
    (peerId: string, remoteStream: MediaStream) => {
      const effectiveMuted =
        !isSpeakerRef.current || hostMutedVoiceSetRef.current.has(peerId);

      remoteStreamsRef.current.set(peerId, remoteStream);
      remoteStream.getAudioTracks().forEach((track) => {
        track.enabled = !effectiveMuted;
      });

      let audioEl = remoteAudioElsRef.current.get(peerId);
      if (!audioEl) {
        audioEl = document.createElement('audio');
        audioEl.autoplay = true;
        audioEl.setAttribute('playsinline', 'true');
        remoteAudioElsRef.current.set(peerId, audioEl);
      }
      if (audioEl.srcObject !== remoteStream) {
        audioEl.srcObject = remoteStream;
      }

      const existingPipeline = remotePipelinesRef.current.get(peerId);
      if (existingPipeline && existingPipeline.streamId === remoteStream.id) {
        syncRemoteAudioMuteStates(isSpeakerRef.current, hostMutedVoiceSetRef.current);
        return;
      }

      teardownRemotePipeline(peerId);

      const ctx = ensureAudioContext();
      if (ctx) {
        try {
          const source = ctx.createMediaStreamSource(remoteStream);

          const highPass = ctx.createBiquadFilter();
          highPass.type = 'highpass';
          highPass.frequency.value = VOICE_HIGHPASS_HZ;
          highPass.Q.value = 0.85;

          const lowPass = ctx.createBiquadFilter();
          lowPass.type = 'lowpass';
          lowPass.frequency.value = INCOMING_LOWPASS_HZ;
          lowPass.Q.value = 0.7;

          const compressor = ctx.createDynamicsCompressor();
          compressor.threshold.value = -22;
          compressor.knee.value = 14;
          compressor.ratio.value = 3.5;
          compressor.attack.value = 0.004;
          compressor.release.value = 0.18;

          const incomingAnalyser = ctx.createAnalyser();
          incomingAnalyser.fftSize = 256;

          const gainNode = ctx.createGain();
          gainNode.gain.value = effectiveMuted ? 0 : 0.92;

          source.connect(highPass);
          highPass.connect(lowPass);
          lowPass.connect(compressor);
          compressor.connect(incomingAnalyser);
          incomingAnalyser.connect(gainNode);
          gainNode.connect(ctx.destination);

          remotePipelinesRef.current.set(peerId, {
            streamId: remoteStream.id,
            gainNode,
            analyser: incomingAnalyser,
            disconnect: () => {
              source.disconnect();
              highPass.disconnect();
              lowPass.disconnect();
              compressor.disconnect();
              incomingAnalyser.disconnect();
              gainNode.disconnect();
            },
          });

          // Keep the DOM <audio> jitter-buffer anchor strictly muted so Web Audio handles all playback cleanly
          audioEl.muted = true;
          audioEl.volume = 0;
          audioEl.play().catch(() => {});
          setConnectedAudioCount(remoteAudioElsRef.current.size);
          return;
        } catch {
          teardownRemotePipeline(peerId);
        }
      }

      // Clean fallback if Web Audio API is unavailable
      audioEl.muted = effectiveMuted;
      audioEl.volume = effectiveMuted ? 0 : 0.92;
      audioEl.play().catch(() => {});
      setConnectedAudioCount(remoteAudioElsRef.current.size);
    },
    [ensureAudioContext, syncRemoteAudioMuteStates, teardownRemotePipeline]
  );

  const setupTankDataChannel = useCallback((peerId: string, channel: RTCDataChannel) => {
    const prev = dataChannelsRef.current.get(peerId);
    if (prev && prev !== channel) {
      try {
        prev.onmessage = null;
        prev.onclose = null;
        prev.onerror = null;
        prev.close();
      } catch {
        // ignore
      }
    }
    dataChannelsRef.current.set(peerId, channel);
    channel.onmessage = (event) => {
      try {
        const parsed = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
        dataChannelListenersRef.current.forEach((listener) => {
          try {
            listener(parsed, peerId);
          } catch {
            // ignore listener error
          }
        });
      } catch {
        // ignore malformed JSON packet
      }
    };
    channel.onclose = () => {
      if (dataChannelsRef.current.get(peerId) === channel) {
        dataChannelsRef.current.delete(peerId);
      }
    };
    channel.onerror = () => {
      // non-fatal data channel notice
    };
  }, []);

  const closePeerConnection = useCallback(
    (peerId: string) => {
      teardownRemotePipeline(peerId);
      remoteStreamsRef.current.delete(peerId);

      const dc = dataChannelsRef.current.get(peerId);
      if (dc) {
        try {
          dc.onmessage = null;
          dc.onclose = null;
          dc.onerror = null;
          dc.close();
        } catch {
          // ignore
        }
        dataChannelsRef.current.delete(peerId);
      }

      const pc = peerConnectionsRef.current.get(peerId);
      if (pc) {
        try {
          pc.onicecandidate = null;
          pc.ontrack = null;
          pc.ondatachannel = null;
          pc.onconnectionstatechange = null;
          pc.close();
        } catch {
          // ignore
        }
        peerConnectionsRef.current.delete(peerId);
      }
      pendingIceRef.current.delete(peerId);
      const audioEl = remoteAudioElsRef.current.get(peerId);
      if (audioEl) {
        try {
          audioEl.pause();
          audioEl.srcObject = null;
        } catch {
          // ignore
        }
        remoteAudioElsRef.current.delete(peerId);
      }
      setConnectedAudioCount(remoteAudioElsRef.current.size);
    },
    [teardownRemotePipeline]
  );

  const cleanupAllPeers = useCallback(() => {
    Array.from(peerConnectionsRef.current.keys()).forEach((id) => {
      closePeerConnection(id);
    });
    setConnectedAudioCount(0);
  }, [closePeerConnection]);

  const getOrCreatePeerConnection = useCallback(
    (targetPeerId: string, currentRoomCode: string): RTCPeerConnection | null => {
      if (typeof RTCPeerConnection === 'undefined') return null;

      const normalizedTargetId = sanitizePeerId(targetPeerId);
      const existing = peerConnectionsRef.current.get(normalizedTargetId);
      if (existing && existing.signalingState !== 'closed') {
        return existing;
      }

      const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });

      const outgoingStream = outgoingProcessedStreamRef.current || rawMicStreamRef.current;
      if (outgoingStream && outgoingStream.getAudioTracks().length > 0) {
        outgoingStream.getAudioTracks().forEach((track) => {
          pc.addTrack(track, outgoingStream);
        });
      } else {
        try {
          pc.addTransceiver('audio', { direction: 'sendrecv' });
        } catch {
          // fallback if browser disallows explicit transceiver before offer
        }
      }

      pc.ondatachannel = (event) => {
        if (
          !event.channel ||
          (event.channel.label &&
            event.channel.label !== 'tank-v3' &&
            event.channel.label !== 'tank-sync' &&
            event.channel.label !== 'tank-live-sync')
        ) {
          return;
        }
        setupTankDataChannel(normalizedTargetId, event.channel);
      };

      pc.onicecandidate = (event) => {
        if (event.candidate) {
          sendFirestoreVoiceSignal(currentRoomCode, {
            fromId: localPeerId,
            toId: normalizedTargetId,
            signalType: 'candidate',
            candidate: event.candidate.candidate,
            sdpMid: event.candidate.sdpMid ?? undefined,
            sdpMLineIndex: event.candidate.sdpMLineIndex ?? undefined,
          }).catch(() => {});
        }
      };

      pc.ontrack = (event) => {
        const remoteStream = event.streams[0] || new MediaStream([event.track]);
        attachRemoteAudioPipeline(normalizedTargetId, remoteStream);
      };

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          closePeerConnection(normalizedTargetId);
        }
      };

      peerConnectionsRef.current.set(normalizedTargetId, pc);
      return pc;
    },
    [attachRemoteAudioPipeline, closePeerConnection, localPeerId, setupTankDataChannel]
  );

  const sendOfferToPeer = useCallback(
    async (targetPeerId: string, currentRoomCode: string) => {
      const normalizedTargetId = sanitizePeerId(targetPeerId);
      const pc = getOrCreatePeerConnection(targetPeerId, currentRoomCode);
      if (!pc || pc.signalingState !== 'stable') return;
      try {
        const existingDc = dataChannelsRef.current.get(normalizedTargetId);
        if (
          !existingDc ||
          existingDc.readyState === 'closed' ||
          existingDc.readyState === 'closing' ||
          existingDc.label !== 'tank-v3'
        ) {
          try {
            const dc = pc.createDataChannel('tank-v3', {
              ordered: false,
              maxRetransmits: 0,
            });
            setupTankDataChannel(normalizedTargetId, dc);
          } catch {
            // ignore if browser fails creating data channel
          }
        }
        const offer = await pc.createOffer({ offerToReceiveAudio: true });
        await pc.setLocalDescription(offer);
        if (offer.sdp) {
          await sendFirestoreVoiceSignal(currentRoomCode, {
            fromId: localPeerId,
            toId: normalizedTargetId,
            signalType: 'offer',
            sdp: offer.sdp,
          });
        }
      } catch {
        // Non-fatal negotiation retry handled on next signal
      }
    },
    [getOrCreatePeerConnection, localPeerId, setupTankDataChannel]
  );

  // Sync Firestore voice_peers & voice_signals for any active room (4-digit private, Quick Match, or Open Group)
  useEffect(() => {
    const cleanRoomCode = roomCode?.trim() || '';
    const validRoom = Boolean(
      enabled && cleanRoomCode.length > 0 && !cleanRoomCode.startsWith('ai_')
    );
    if (!validRoom) {
      activeRoomRef.current = undefined;
      setVoicePeers([]);
      cleanupAllPeers();
      return;
    }

    activeRoomRef.current = cleanRoomCode;

    // Publish local voice presence
    upsertFirestoreVoicePeer(cleanRoomCode, {
      peerId: localPeerId,
      name: localPlayer.name,
      avatar: localPlayer.avatar,
      micEnabled: isMicRef.current,
    }).catch(() => {});

    const unsubPeers = subscribeToFirestoreVoicePeers(cleanRoomCode, (peers) => {
      setVoicePeers(peers);

      const remoteIds = new Set(
        peers.filter((p) => sanitizePeerId(p.peerId) !== localPeerId).map((p) => sanitizePeerId(p.peerId))
      );

      // Clean up departed peers
      Array.from(peerConnectionsRef.current.keys()).forEach((existingId) => {
        if (!remoteIds.has(existingId)) {
          closePeerConnection(existingId);
        }
      });

      // Role-aware offer initiator: P1 creates 'tank-sync' DataChannel before offer; P2 attaches ondatachannel
      remoteIds.forEach((remoteId) => {
        const shouldInitiate =
          localRoleRef.current === 'P1'
            ? true
            : localRoleRef.current === 'P2'
            ? false
            : localPeerId < remoteId;
        if (!peerConnectionsRef.current.has(remoteId) && shouldInitiate) {
          void sendOfferToPeer(remoteId, cleanRoomCode);
        }
      });
    });

    const unsubSignals = subscribeToFirestoreVoiceSignals(
      cleanRoomCode,
      localPeerId,
      async (sig: FirestoreVoiceSignal) => {
        const fromPeerId = sanitizePeerId(sig.fromId || '');
        if (!fromPeerId || fromPeerId === localPeerId) return;

        if (sig.signalType === 'hangup') {
          closePeerConnection(fromPeerId);
          return;
        }

        const pc = getOrCreatePeerConnection(fromPeerId, cleanRoomCode);
        if (!pc) return;

        try {
          if (sig.signalType === 'offer' && sig.sdp) {
            await pc.setRemoteDescription(new RTCSessionDescription({ type: 'offer', sdp: sig.sdp }));
            const buffered = pendingIceRef.current.get(fromPeerId) || [];
            for (const c of buffered) {
              await pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {});
            }
            pendingIceRef.current.delete(fromPeerId);

            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            if (answer.sdp) {
              await sendFirestoreVoiceSignal(cleanRoomCode, {
                fromId: localPeerId,
                toId: fromPeerId,
                signalType: 'answer',
                sdp: answer.sdp,
              });
            }
          } else if (sig.signalType === 'answer' && sig.sdp) {
            if (pc.signalingState !== 'stable') {
              await pc.setRemoteDescription(
                new RTCSessionDescription({ type: 'answer', sdp: sig.sdp })
              );
              const buffered = pendingIceRef.current.get(fromPeerId) || [];
              for (const c of buffered) {
                await pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {});
              }
              pendingIceRef.current.delete(fromPeerId);
            }
          } else if (sig.signalType === 'candidate' && sig.candidate) {
            const iceInit: RTCIceCandidateInit = {
              candidate: sig.candidate,
              sdpMid: sig.sdpMid ?? null,
              sdpMLineIndex: sig.sdpMLineIndex ?? null,
            };
            if (pc.remoteDescription && pc.remoteDescription.type) {
              await pc.addIceCandidate(new RTCIceCandidate(iceInit)).catch(() => {});
            } else {
              const queue = pendingIceRef.current.get(fromPeerId) || [];
              queue.push(iceInit);
              pendingIceRef.current.set(fromPeerId, queue);
            }
          }
        } catch {
          // Non-fatal WebRTC signaling race ignored cleanly
        }
      }
    );

    return () => {
      unsubPeers();
      unsubSignals();
      removeFirestoreVoicePeer(cleanRoomCode, localPeerId).catch(() => {});
      stopLocalMicStream();
      setIsMicEnabled(false);
      setIsConnectingMic(false);
      cleanupAllPeers();
    };
  }, [
    cleanupAllPeers,
    closePeerConnection,
    enabled,
    getOrCreatePeerConnection,
    localPeerId,
    localPlayer.avatar,
    localPlayer.name,
    roomCode,
    sendOfferToPeer,
    stopLocalMicStream,
  ]);

  // If P1 role activates on an existing RTCPeerConnection without an open 'tank-sync' DataChannel, open & negotiate it
  useEffect(() => {
    const cleanRoomCode = activeRoomRef.current;
    if (!cleanRoomCode || localRole !== 'P1') return;
    peerConnectionsRef.current.forEach((pc, remoteId) => {
      const dc = dataChannelsRef.current.get(remoteId);
      if (
        pc.signalingState === 'stable' &&
        (!dc || dc.readyState === 'closed' || dc.readyState === 'closing')
      ) {
        void sendOfferToPeer(remoteId, cleanRoomCode);
      }
    });
  }, [localRole, roomCode, voicePeers.length, sendOfferToPeer]);

  // Enforce immediate mic shutdown when Host mutes this participant
  useEffect(() => {
    if (!isHostMutedMic) return;
    stopLocalMicStream();
    setIsMicEnabled(false);
    setIsConnectingMic(false);
    if (activeRoomRef.current) {
      upsertFirestoreVoicePeer(activeRoomRef.current, {
        peerId: localPeerId,
        name: localPlayer.name,
        avatar: localPlayer.avatar,
        micEnabled: false,
      }).catch(() => {});
    }
  }, [isHostMutedMic, localPeerId, localPlayer.avatar, localPlayer.name, stopLocalMicStream]);

  // Cleanup local media and shared AudioContext on unmount
  useEffect(() => {
    return () => {
      stopLocalMicStream();
      cleanupAllPeers();
      if (sharedAudioCtxRef.current && sharedAudioCtxRef.current.state !== 'closed') {
        sharedAudioCtxRef.current.close().catch(() => {});
        sharedAudioCtxRef.current = null;
      }
    };
  }, [cleanupAllPeers, stopLocalMicStream]);

  const toggleMic = useCallback(async () => {
    setVoiceError(null);
    ensureAudioContext();

    if (isHostMutedMic) {
      setIsMicEnabled(false);
      setVoiceError('Your microphone was muted by the Room Host.');
      return;
    }

    if (isConnectingMicRef.current) return;

    if (isMicRef.current) {
      // Turn Mic OFF cleanly
      stopLocalMicStream();
      setIsMicEnabled(false);
      if (activeRoomRef.current) {
        upsertFirestoreVoicePeer(activeRoomRef.current, {
          peerId: localPeerId,
          name: localPlayer.name,
          avatar: localPlayer.avatar,
          micEnabled: false,
        }).catch(() => {});
      }
      return;
    }

    // Turn Mic ON with hardware DSP + Web Audio voice shaping
    isConnectingMicRef.current = true;
    setIsConnectingMic(true);
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('Microphone audio is not supported by this browser.');
      }
      if (rawMicStreamRef.current) {
        stopLocalMicStream();
      }
      const rawStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
          sampleRate: 48000,
        },
        video: false,
      });

      rawMicStreamRef.current = rawStream;
      const cleanStream = createCleanOutgoingMicStream(rawStream);
      setIsMicEnabled(true);

      const audioTrack =
        cleanStream.getAudioTracks()[0] || rawStream.getAudioTracks()[0];
      const currentRoom = activeRoomRef.current;

      if (audioTrack) {
        peerConnectionsRef.current.forEach((pc, remoteId) => {
          if (pc.connectionState === 'closed' || pc.signalingState === 'closed') return;
          const existingAudioSender = pc
            .getSenders()
            .find((s) => s.track?.kind === 'audio' || !s.track);
          if (existingAudioSender) {
            if (existingAudioSender.track !== audioTrack) {
              existingAudioSender.replaceTrack(audioTrack).catch(() => {});
            }
            const matchingTransceiver = pc
              .getTransceivers()
              .find((t) => t.sender === existingAudioSender);
            if (
              matchingTransceiver &&
              matchingTransceiver.currentDirection !== 'sendrecv' &&
              matchingTransceiver.currentDirection !== 'sendonly'
            ) {
              try {
                matchingTransceiver.direction = 'sendrecv';
              } catch {
                // ignore read-only direction in older browsers
              }
              if (currentRoom && pc.signalingState === 'stable') {
                sendOfferToPeer(remoteId, currentRoom).catch(() => {});
              }
            }
          } else {
            pc.addTrack(audioTrack, cleanStream);
            if (currentRoom && pc.signalingState === 'stable') {
              sendOfferToPeer(remoteId, currentRoom).catch(() => {});
            }
          }
        });
      }

      if (currentRoom) {
        upsertFirestoreVoicePeer(currentRoom, {
          peerId: localPeerId,
          name: localPlayer.name,
          avatar: localPlayer.avatar,
          micEnabled: true,
        }).catch(() => {});
      }
    } catch (err: any) {
      stopLocalMicStream();
      setIsMicEnabled(false);
      setVoiceError(
        err?.name === 'NotAllowedError'
          ? 'Microphone permission denied. Allow mic access in browser settings to talk.'
          : err?.message || 'Unable to access microphone hardware.'
      );
    } finally {
      isConnectingMicRef.current = false;
      setIsConnectingMic(false);
    }
  }, [
    createCleanOutgoingMicStream,
    ensureAudioContext,
    isHostMutedMic,
    localPeerId,
    localPlayer.avatar,
    localPlayer.name,
    sendOfferToPeer,
    stopLocalMicStream,
  ]);

  const toggleSpeaker = useCallback(() => {
    ensureAudioContext();
    setIsSpeakerEnabled((prev) => {
      const next = !prev;
      isSpeakerRef.current = next;
      syncRemoteAudioMuteStates(next, hostMutedVoiceSetRef.current);
      return next;
    });
  }, [ensureAudioContext, syncRemoteAudioMuteStates]);

  const setPttPressed = useCallback(
    (pressed: boolean) => {
      isPttPressedRef.current = pressed;
      setIsPttPressedState(pressed);
      const outGain = outgoingGainNodeRef.current;
      const ctx = sharedAudioCtxRef.current;
      if (outGain && isPushToTalkRef.current) {
        const target = pressed ? 1.0 : 0.0;
        try {
          if (ctx && ctx.state === 'running') {
            outGain.gain.setTargetAtTime(target, ctx.currentTime, 0.012);
          } else {
            outGain.gain.value = target;
          }
        } catch {
          outGain.gain.value = target;
        }
      }
    },
    []
  );

  const togglePushToTalk = useCallback(() => {
    ensureAudioContext();
    setIsPushToTalk((prev) => {
      const next = !prev;
      isPushToTalkRef.current = next;
      if (!next) {
        isPttPressedRef.current = false;
        setIsPttPressedState(false);
      }
      const outGain = outgoingGainNodeRef.current;
      const ctx = sharedAudioCtxRef.current;
      if (outGain) {
        const target = next ? (isPttPressedRef.current ? 1.0 : 0.0) : 1.0;
        try {
          if (ctx && ctx.state === 'running') {
            outGain.gain.setTargetAtTime(target, ctx.currentTime, 0.015);
          } else {
            outGain.gain.value = target;
          }
        } catch {
          outGain.gain.value = target;
        }
      }
      return next;
    });
  }, [ensureAudioContext]);

  const clearVoiceError = useCallback(() => {
    setVoiceError(null);
  }, []);

  const sendDataChannelMessage = useCallback((payload: unknown) => {
    if (dataChannelsRef.current.size === 0) return;
    let serialized: string;
    try {
      serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
    } catch {
      return;
    }
    dataChannelsRef.current.forEach((dc) => {
      if (dc.readyState === 'open') {
        try {
          dc.send(serialized);
        } catch {
          // ignore transient send failure
        }
      }
    });
  }, []);

  const subscribeDataChannel = useCallback(
    (listener: (data: any, fromPeerId: string) => void) => {
      dataChannelListenersRef.current.add(listener);
      return () => {
        dataChannelListenersRef.current.delete(listener);
      };
    },
    []
  );

  return {
    isMicEnabled,
    isSpeakerEnabled,
    isConnectingMic,
    isSpeaking,
    isPushToTalk,
    isPttPressed,
    isSpeakerDuckingActive,
    isHostMutedMic,
    voiceError,
    voicePeers,
    connectedAudioCount,
    toggleMic,
    toggleSpeaker,
    togglePushToTalk,
    setPttPressed,
    clearVoiceError,
    sendDataChannelMessage,
    subscribeDataChannel,
  };
}
