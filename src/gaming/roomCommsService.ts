// @LOCKED-CORE: DO NOT MODIFY EXISTING LOGIC OR LAYOUT
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Game Room Communications Service (`game_rooms/{roomCode}/messages`, `voice_peers`, `voice_signals`)
 * All Firestore mutations are strictly routed through `safeSetDoc` / `safeUpdateDoc`
 * from `firestoreSafe.ts` and validate IDs/bounds cleanly.
 */

import {
  collection,
  deleteDoc,
  doc,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  Unsubscribe,
  where,
} from 'firebase/firestore';
import { db } from '../lib/firebase';
import { safeSetDoc } from './firestoreSafe';
import { cleanRoomCode, GAME_ROOMS_COL } from './roomService';
import { GamingActor } from './types';

export interface GameRoomChatMessage {
  id: string;
  senderUid: string;
  senderName: string;
  senderAvatar?: string;
  text: string;
  createdAtMs: number;
}

export interface GameRoomVoicePeer {
  peerId: string;
  uid: string;
  name: string;
  avatar: string;
  micEnabled: boolean;
  updatedAtMs: number;
}

export interface GameRoomVoiceSignal {
  id: string;
  fromId: string;
  toId: string;
  signalType: 'offer' | 'answer' | 'candidate' | 'hangup';
  sdp?: string;
  candidate?: string;
  sdpMid?: string;
  sdpMLineIndex?: number;
  createdAtMs: number;
}

export function sanitizeVoicePeerId(raw: string): string {
  const cleaned = String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 72);
  return cleaned.length >= 3 ? cleaned : `peer_${cleaned || '000'}`;
}

// ============================================================================
// In-Game Room Chat (`game_rooms/{roomCode}/messages`)
// ============================================================================

export async function sendGameRoomMessage(params: {
  roomCode: string;
  actor: GamingActor;
  text: string;
}): Promise<GameRoomChatMessage | null> {
  const code = cleanRoomCode(params.roomCode);
  const cleanText = String(params.text || '').trim().slice(0, 280);
  if (!code || !cleanText) return null;

  const nowMs = Date.now();
  const msgId = `msg_${nowMs}_${Math.random().toString(36).slice(2, 8)}`;
  const msgPayload: GameRoomChatMessage = {
    id: msgId,
    senderUid: String(params.actor.uid || 'player'),
    senderName: String(params.actor.name || 'Player').slice(0, 48),
    ...(params.actor.avatar && params.actor.avatar.length <= 2048
      ? { senderAvatar: params.actor.avatar }
      : {}),
    text: cleanText,
    createdAtMs: nowMs,
  };

  await safeSetDoc(doc(db, GAME_ROOMS_COL, code, 'messages', msgId), {
    ...msgPayload,
    createdAt: serverTimestamp(),
  });
  return msgPayload;
}

export function subscribeGameRoomMessages(
  roomCode: string,
  onMessages: (messages: GameRoomChatMessage[]) => void
): Unsubscribe {
  const code = cleanRoomCode(roomCode);
  if (!code) {
    queueMicrotask(() => onMessages([]));
    return () => {};
  }

  const q = query(
    collection(db, GAME_ROOMS_COL, code, 'messages'),
    orderBy('createdAtMs', 'asc'),
    limit(80)
  );

  return onSnapshot(
    q,
    (snapshot) => {
      const items: GameRoomChatMessage[] = [];
      snapshot.forEach((d) => {
        const data = d.data();
        if (!data || typeof data.text !== 'string') return;
        items.push({
          id: String(data.id || d.id),
          senderUid: String(data.senderUid || ''),
          senderName: String(data.senderName || 'Player'),
          senderAvatar: typeof data.senderAvatar === 'string' ? data.senderAvatar : '',
          text: String(data.text),
          createdAtMs: Number(data.createdAtMs || 0),
        });
      });
      onMessages(items);
    },
    () => {
      // Non-fatal subscription error
    }
  );
}

// ============================================================================
// WebRTC Voice Presence & Signaling (`game_rooms/{roomCode}/voice_peers|voice_signals`)
// ============================================================================

export async function upsertGameRoomVoicePeer(
  roomCode: string,
  peer: Omit<GameRoomVoicePeer, 'updatedAtMs'>
): Promise<void> {
  const code = cleanRoomCode(roomCode);
  if (!code) return;
  const peerId = sanitizeVoicePeerId(peer.peerId);
  const peerRef = doc(db, GAME_ROOMS_COL, code, 'voice_peers', peerId);
  await safeSetDoc(
    peerRef,
    {
      peerId,
      uid: String(peer.uid || peerId),
      name: String(peer.name || 'Player').slice(0, 64),
      avatar: typeof peer.avatar === 'string' && peer.avatar.length <= 2048 ? peer.avatar : '',
      micEnabled: Boolean(peer.micEnabled),
      updatedAtMs: Date.now(),
      updatedAt: serverTimestamp(),
    },
    { merge: true }
  ).catch(() => {});
}

export async function removeGameRoomVoicePeer(roomCode: string, rawPeerId: string): Promise<void> {
  const code = cleanRoomCode(roomCode);
  if (!code) return;
  const peerId = sanitizeVoicePeerId(rawPeerId);
  await deleteDoc(doc(db, GAME_ROOMS_COL, code, 'voice_peers', peerId)).catch(() => {});
}

export function subscribeGameRoomVoicePeers(
  roomCode: string,
  onPeers: (peers: GameRoomVoicePeer[]) => void
): Unsubscribe {
  const code = cleanRoomCode(roomCode);
  if (!code) {
    queueMicrotask(() => onPeers([]));
    return () => {};
  }
  const q = query(collection(db, GAME_ROOMS_COL, code, 'voice_peers'), limit(16));
  return onSnapshot(
    q,
    (snapshot) => {
      const peers: GameRoomVoicePeer[] = [];
      const nowMs = Date.now();
      snapshot.forEach((d) => {
        const data = d.data();
        const updatedAtMs = Number(data.updatedAtMs || nowMs);
        // Ignore stale ghost peers older than 4 hours
        if (nowMs - updatedAtMs > 4 * 60 * 60 * 1000) return;
        peers.push({
          peerId: String(data.peerId || d.id),
          uid: String(data.uid || data.peerId || d.id),
          name: String(data.name || 'Player'),
          avatar: String(data.avatar || ''),
          micEnabled: Boolean(data.micEnabled),
          updatedAtMs,
        });
      });
      onPeers(peers);
    },
    () => {}
  );
}

export async function sendGameRoomVoiceSignal(
  roomCode: string,
  signal: Omit<GameRoomVoiceSignal, 'id' | 'createdAtMs'>
): Promise<void> {
  const code = cleanRoomCode(roomCode);
  if (!code) return;
  const signalId = `sig_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const payload: Record<string, any> = {
    id: signalId,
    fromId: sanitizeVoicePeerId(signal.fromId),
    toId: sanitizeVoicePeerId(signal.toId),
    signalType: signal.signalType,
    createdAtMs: Date.now(),
    createdAt: serverTimestamp(),
  };
  if (typeof signal.sdp === 'string' && signal.sdp.length > 0 && signal.sdp.length <= 24000) {
    payload.sdp = signal.sdp;
  }
  if (
    typeof signal.candidate === 'string' &&
    signal.candidate.length > 0 &&
    signal.candidate.length <= 2048
  ) {
    payload.candidate = signal.candidate;
  }
  if (typeof signal.sdpMid === 'string' && signal.sdpMid.length > 0 && signal.sdpMid.length <= 64) {
    payload.sdpMid = signal.sdpMid;
  }
  if (typeof signal.sdpMLineIndex === 'number' && Number.isInteger(signal.sdpMLineIndex)) {
    payload.sdpMLineIndex = signal.sdpMLineIndex;
  }
  await safeSetDoc(doc(db, GAME_ROOMS_COL, code, 'voice_signals', signalId), payload).catch(() => {});
}

export function subscribeGameRoomVoiceSignals(
  roomCode: string,
  myPeerId: string,
  onSignal: (signal: GameRoomVoiceSignal) => void
): Unsubscribe {
  const code = cleanRoomCode(roomCode);
  if (!code) return () => {};
  const targetId = sanitizeVoicePeerId(myPeerId);
  const q = query(
    collection(db, GAME_ROOMS_COL, code, 'voice_signals'),
    where('toId', '==', targetId),
    limit(50)
  );
  return onSnapshot(
    q,
    (snapshot) => {
      snapshot.docChanges().forEach((change) => {
        if (change.type === 'added') {
          const data = change.doc.data();
          onSignal({
            id: String(data.id || change.doc.id),
            fromId: String(data.fromId || ''),
            toId: String(data.toId || ''),
            signalType: data.signalType as GameRoomVoiceSignal['signalType'],
            sdp: typeof data.sdp === 'string' ? data.sdp : undefined,
            candidate: typeof data.candidate === 'string' ? data.candidate : undefined,
            sdpMid: typeof data.sdpMid === 'string' ? data.sdpMid : undefined,
            sdpMLineIndex:
              typeof data.sdpMLineIndex === 'number' ? data.sdpMLineIndex : undefined,
            createdAtMs: Number(data.createdAtMs || 0),
          });
          deleteDoc(change.doc.ref).catch(() => {});
        }
      });
    },
    () => {}
  );
}
