// @LOCKED-CORE: DO NOT MODIFY EXISTING LOGIC OR LAYOUT
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Unified React Hook for `game_rooms/{roomCode}`
 * - Subscribes via Firestore `onSnapshot`
 * - Enforces a visible 12-second human turn countdown (with auto-action callback on expiry)
 * - Runs a deterministic 1000ms AI Bot Auto-Play watchdog whenever `seats[currentTurnIndex].isBot === true`
 */

import { useEffect, useRef, useState } from 'react';
import {
  BOT_AUTOPLAY_DELAY_MS,
  GameRoomDoc,
  GamingActor,
  HUMAN_TURN_LIMIT_SEC,
} from './types';
import { getCatalogMeta, subscribeGameRoom } from './roomService';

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
  const onBotTurnRef = useRef(onBotTurn);
  const onHumanTimeoutRef = useRef(onHumanTimeout);
  const onRoomClosedRef = useRef(onRoomClosed);
  const botExecLockRef = useRef<string>('');
  const timeoutExecLockRef = useRef<string>('');

  onBotTurnRef.current = onBotTurn;
  onHumanTimeoutRef.current = onHumanTimeout;
  onRoomClosedRef.current = onRoomClosed;

  useEffect(() => {
    if (!roomCode) {
      roomRef.current = null;
      setRoom(null);
      return;
    }
    let isMounted = true;
    let unsub: (() => void) | null = null;
    try {
      unsub = subscribeGameRoom(
        roomCode,
        (nextRoom) => {
          if (!isMounted) return;
          roomRef.current = nextRoom;
          setRoom(nextRoom);
        },
        () => {
          if (!isMounted) return;
          roomRef.current = null;
          setRoom(null);
          onRoomClosedRef.current?.();
        }
      );
    } catch {
      if (isMounted) {
        roomRef.current = null;
        setRoom(null);
      }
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
  const safeSeats = Array.isArray(room?.seats) ? room.seats : [];
  const activeTurnIndex =
    safeSeats.length > 0 ? Math.min(safeSeats.length - 1, Math.max(0, room?.currentTurnIndex ?? 0)) : 0;
  const activeTurnStartedAt = room?.turnStartedAt ?? 0;
  const activeDice = room?.diceValue ?? null;
  const activeGameId = room?.gameId || 'tank_battle';
  const activeHostUid = room?.hostUid || '';
  const activeSeat = safeSeats[activeTurnIndex];
  const isCurrentSeatBot = Boolean(activeSeat?.isBot);
  const activeSeatUid = activeSeat?.uid || '';
  const isTurnBasedGame = Boolean(room && getCatalogMeta(room.gameId).turnBased);

  // 1) Guaranteed 1.0s AI Bot Auto-Play Watchdog
  useEffect(() => {
    if (
      !activeCode ||
      activeStatus !== 'playing' ||
      !isTurnBasedGame ||
      !isCurrentSeatBot ||
      activeHostUid !== actor.uid
    ) {
      return;
    }

    const lockKey = `${activeCode}:${activeGameId}:${activeTurnIndex}:${activeTurnStartedAt}:${String(activeDice)}`;
    if (botExecLockRef.current === lockKey) return;

    const timer = window.setTimeout(() => {
      const live = roomRef.current;
      if (!live || live.roomCode !== activeCode || live.status !== 'playing') return;
      const seat = live.seats[live.currentTurnIndex];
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
    activeStatus,
    activeTurnIndex,
    activeTurnStartedAt,
    actor.uid,
    isCurrentSeatBot,
    isTurnBasedGame,
  ]);

  // 2) Visible 12s Human Turn Countdown + Auto-Action Watchdog
  useEffect(() => {
    if (!activeCode || activeStatus !== 'playing' || !isTurnBasedGame || isCurrentSeatBot) {
      setTurnSecondsLeft(HUMAN_TURN_LIMIT_SEC);
      return;
    }

    const updateTick = () => {
      const elapsedSec = Math.max(0, Math.floor((Date.now() - activeTurnStartedAt) / 1000));
      const remaining = Math.max(0, HUMAN_TURN_LIMIT_SEC - elapsedSec);
      setTurnSecondsLeft(remaining);

      const shouldExecuteTimeout =
        (remaining === 0 && activeSeatUid === actor.uid) ||
        (elapsedSec >= HUMAN_TURN_LIMIT_SEC + 1 && activeHostUid === actor.uid);

      if (shouldExecuteTimeout) {
        const timeoutKey = `${activeCode}:${activeTurnIndex}:${activeTurnStartedAt}`;
        if (timeoutExecLockRef.current !== timeoutKey) {
          timeoutExecLockRef.current = timeoutKey;
          const live = roomRef.current;
          if (live && live.status === 'playing' && !live.seats[live.currentTurnIndex]?.isBot) {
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
    activeSeatUid,
    activeStatus,
    activeTurnIndex,
    activeTurnStartedAt,
    actor.uid,
    isCurrentSeatBot,
    isTurnBasedGame,
  ]);

  return {
    room,
    roomRef,
    turnSecondsLeft,
    isTurnBasedGame,
    activeSeat,
    isMyTurn: Boolean(activeSeat && !activeSeat.isBot && activeSeat.uid === actor.uid),
  };
}
