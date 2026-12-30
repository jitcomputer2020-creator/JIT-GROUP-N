// @LOCKED-CORE: DO NOT MODIFY EXISTING LOGIC OR LAYOUT
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Unified React Hook for `game_rooms/{roomCode}`
 * - Single stable Firestore `onSnapshot` listener with monotonic `moveSeq` / `updatedAt` guard
 * - Does NOT drop the active room on transient tab switches or brief network hiccups
 * - Enforces strict `currentTurnUid === actor.uid && phase === 'playing'` turn lock
 * - Runs 1000ms AI Bot Auto-Play, 12s Human Turn Countdown, and 5.5s animating recovery
 */

import { useEffect, useRef, useState } from 'react';
import {
  BOT_AUTOPLAY_DELAY_MS,
  GameRoomDoc,
  GamingActor,
  HUMAN_TURN_LIMIT_SEC,
} from './types';
import {
  getCatalogMeta,
  recoverStuckAnimatingPhase,
  subscribeGameRoom,
} from './roomService';

interface UseGameRoomOptions {
  roomCode: string | null;
  actor: GamingActor;
  onBotTurn?: (room: GameRoomDoc) => void | Promise<void>;
  onHumanTimeout?: (room: GameRoomDoc) => void | Promise<void>;
  onRoomClosed?: () => void;
}

export function useGameRoom({
  roomCode,
  actor,
  onBotTurn,
  onHumanTimeout,
  onRoomClosed,
}: UseGameRoomOptions) {
  const [room, setRoom] = useState<GameRoomDoc | null>(null);
  const [turnSecondsLeft, setTurnSecondsLeft] = useState<number>(HUMAN_TURN_LIMIT_SEC);

  const roomRef = useRef<GameRoomDoc | null>(null);
  const lastAcceptedSeqRef = useRef<{ roomCode: string; moveSeq: number; updatedAt: number }>({
    roomCode: '',
    moveSeq: -1,
    updatedAt: 0,
  });
  const onBotTurnRef = useRef(onBotTurn);
  const onHumanTimeoutRef = useRef(onHumanTimeout);
  const onRoomClosedRef = useRef(onRoomClosed);
  const botExecLockRef = useRef<string>('');
  const timeoutExecLockRef = useRef<string>('');
  const animatingRecoveryLockRef = useRef<string>('');

  onBotTurnRef.current = onBotTurn;
  onHumanTimeoutRef.current = onHumanTimeout;
  onRoomClosedRef.current = onRoomClosed;

  useEffect(() => {
    if (!roomCode) {
      roomRef.current = null;
      lastAcceptedSeqRef.current = { roomCode: '', moveSeq: -1, updatedAt: 0 };
      setRoom(null);
      return;
    }

    let isMounted = true;
    let unsub: (() => void) | null = null;

    // Reset monotonic guard only when switching to a genuinely different roomCode
    if (lastAcceptedSeqRef.current.roomCode !== roomCode) {
      lastAcceptedSeqRef.current = { roomCode, moveSeq: -1, updatedAt: 0 };
      botExecLockRef.current = '';
      timeoutExecLockRef.current = '';
      animatingRecoveryLockRef.current = '';
    }

    try {
      unsub = subscribeGameRoom(
        roomCode,
        (nextRoom) => {
          if (!isMounted) return;
          const prevSeq = lastAcceptedSeqRef.current;
          const nextMoveSeq = Number(nextRoom.moveSeq || 0);
          const nextUpdatedAt = Number(nextRoom.updatedAt || 0);

          // Ignore strictly older authoritative snapshots (delayed/duplicate delivery)
          if (prevSeq.roomCode === nextRoom.roomCode && prevSeq.moveSeq >= 0) {
            if (nextMoveSeq < prevSeq.moveSeq) {
              return;
            }
            if (nextMoveSeq === prevSeq.moveSeq && nextUpdatedAt < prevSeq.updatedAt) {
              return;
            }
          }

          lastAcceptedSeqRef.current = {
            roomCode: nextRoom.roomCode,
            moveSeq: nextMoveSeq,
            updatedAt: nextUpdatedAt,
          };
          roomRef.current = nextRoom;
          setRoom(nextRoom);
        },
        () => {
          // Document truly deleted / missing
          if (!isMounted) return;
          roomRef.current = null;
          lastAcceptedSeqRef.current = { roomCode: '', moveSeq: -1, updatedAt: 0 };
          setRoom(null);
          onRoomClosedRef.current?.();
        },
        () => {
          // Transient error / tab suspend — keep current room state intact so Firestore auto-resyncs
        }
      );
    } catch {
      // Preserve room state on transient subscribe hiccup
    }

    return () => {
      isMounted = false;
      try {
        unsub?.();
      } catch {
        // Ignore teardown errors on stale Firestore listeners
      }
    };
  }, [roomCode]);

  const activeCode = room?.roomCode || '';
  const activeStatus = room?.status || '';
  const activePhase = room?.phase || (activeStatus === 'playing' ? 'playing' : activeStatus === 'finished' ? 'finished' : 'waiting');
  const safeSeats = Array.isArray(room?.seats) ? room.seats : [];
  const activeTurnIndex =
    safeSeats.length > 0 ? Math.min(safeSeats.length - 1, Math.max(0, room?.currentTurnIndex ?? 0)) : 0;
  const activeTurnUid = room?.currentTurnUid || safeSeats[activeTurnIndex]?.uid || '';
  const activeTurnStartedAt = room?.turnStartedAt ?? 0;
  const activeMoveSeq = Number(room?.moveSeq || 0);
  const activeTurnNumber = Math.max(1, Number(room?.turnNumber || 1));
  const activeRoundNumber = Math.max(1, Number(room?.roundNumber || 1));
  const activeDice = room?.diceValue ?? null;
  const activeGameId = room?.gameId || 'tank_battle';
  const activeHostUid = room?.hostUid || '';
  const activeSeat = safeSeats.find((s) => s.uid === activeTurnUid) || safeSeats[activeTurnIndex];
  const isCurrentSeatBot = Boolean(activeSeat?.isBot);
  const activeSeatUid = activeSeat?.uid || activeTurnUid;
  const isTurnBasedGame = Boolean(room && getCatalogMeta(room.gameId).turnBased);
  const activeShotId = room?.lastShot?.shotId || '';
  const activeShotAt = Number(room?.lastShot?.createdAt || 0);

  // 1) Guaranteed 1.0s AI Bot Auto-Play Watchdog
  useEffect(() => {
    if (
      !activeCode ||
      activeStatus !== 'playing' ||
      activePhase !== 'playing' ||
      !isTurnBasedGame ||
      !isCurrentSeatBot ||
      activeHostUid !== actor.uid
    ) {
      return;
    }

    const lockKey = `${activeCode}:${activeGameId}:${activeMoveSeq}:${activeTurnUid}:${String(activeDice)}`;
    if (botExecLockRef.current === lockKey) return;

    const timer = window.setTimeout(() => {
      const live = roomRef.current;
      if (
        !live ||
        live.roomCode !== activeCode ||
        live.status !== 'playing' ||
        (live.phase && live.phase !== 'playing')
      ) {
        return;
      }
      const seat = live.seats.find((s) => s.uid === live.currentTurnUid) || live.seats[live.currentTurnIndex];
      if (!seat?.isBot || botExecLockRef.current === lockKey) return;
      botExecLockRef.current = lockKey;
      void onBotTurnRef.current?.(live);
    }, BOT_AUTOPLAY_DELAY_MS);

    return () => window.clearTimeout(timer);
  }, [
    activeCode,
    activeDice,
    activeGameId,
    activeHostUid,
    activeMoveSeq,
    activePhase,
    activeStatus,
    activeTurnUid,
    actor.uid,
    isCurrentSeatBot,
    isTurnBasedGame,
  ]);

  // 2) Visible 12s Human Turn Countdown + Auto-Action Watchdog
  useEffect(() => {
    if (
      !activeCode ||
      activeStatus !== 'playing' ||
      activePhase !== 'playing' ||
      !isTurnBasedGame ||
      isCurrentSeatBot
    ) {
      setTurnSecondsLeft(HUMAN_TURN_LIMIT_SEC);
      return;
    }

    const updateTick = () => {
      const elapsedSec = Math.max(0, Math.floor((Date.now() - activeTurnStartedAt) / 1000));
      const remaining = Math.max(0, HUMAN_TURN_LIMIT_SEC - elapsedSec);
      setTurnSecondsLeft(remaining);

      const shouldExecuteTimeout =
        (remaining === 0 && activeSeatUid === actor.uid) ||
        (elapsedSec >= HUMAN_TURN_LIMIT_SEC + 2 && activeHostUid === actor.uid);

      if (shouldExecuteTimeout) {
        const timeoutKey = `${activeCode}:${activeMoveSeq}:${activeTurnNumber}:${activeTurnUid}`;
        if (timeoutExecLockRef.current !== timeoutKey) {
          timeoutExecLockRef.current = timeoutKey;
          const live = roomRef.current;
          if (
            live &&
            live.status === 'playing' &&
            (live.phase === 'playing' || !live.phase) &&
            !live.seats[live.currentTurnIndex]?.isBot
          ) {
            void onHumanTimeoutRef.current?.(live);
          }
        }
      }
    };

    updateTick();
    const interval = window.setInterval(updateTick, 500);
    return () => window.clearInterval(interval);
  }, [
    activeCode,
    activeHostUid,
    activeMoveSeq,
    activePhase,
    activeSeatUid,
    activeStatus,
    activeTurnNumber,
    activeTurnStartedAt,
    activeTurnUid,
    actor.uid,
    isCurrentSeatBot,
    isTurnBasedGame,
  ]);

  // 3) Safety recovery if phase === 'animating' lingers past 5.5s (e.g., shooter closed tab mid-shot)
  useEffect(() => {
    if (!activeCode || activeStatus !== 'playing' || activePhase !== 'animating') {
      return;
    }
    const elapsed = Math.max(0, Date.now() - (activeShotAt || activeTurnStartedAt || Date.now()));
    const waitMs = Math.max(600, 5500 - elapsed);
    const lockKey = `${activeCode}:${activeShotId}:${activeMoveSeq}`;

    const timer = window.setTimeout(() => {
      const live = roomRef.current;
      if (!live || live.roomCode !== activeCode || live.status !== 'playing' || live.phase !== 'animating') {
        return;
      }
      if (animatingRecoveryLockRef.current === lockKey) return;
      animatingRecoveryLockRef.current = lockKey;
      void recoverStuckAnimatingPhase(activeCode, activeShotId);
    }, waitMs);

    return () => window.clearTimeout(timer);
  }, [activeCode, activeMoveSeq, activePhase, activeShotAt, activeShotId, activeStatus, activeTurnStartedAt]);

  const isMyTurn = Boolean(
    room &&
      room.status === 'playing' &&
      (room.phase === 'playing' || !room.phase) &&
      activeSeat &&
      !activeSeat.isBot &&
      activeTurnUid === actor.uid
  );

  return {
    room,
    roomRef,
    turnSecondsLeft,
    isTurnBasedGame,
    activeSeat,
    isMyTurn,
    roomPhase: activePhase,
    turnNumber: activeTurnNumber,
    roundNumber: activeRoundNumber,
    moveSeq: activeMoveSeq,
  };
}
