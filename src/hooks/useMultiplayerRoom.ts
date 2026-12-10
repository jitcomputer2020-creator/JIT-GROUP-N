/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Shared Real-Time Multiplayer Room Hook
 * Binds any active game board to its Firestore `gameRooms/{roomId}` document via onSnapshot,
 * tracks Firebase Auth UID in real time, enforces strict seat/turn authorization across all games,
 * drives the synchronized 12-second human turn countdown timer with atomic timeout auto-skip,
 * deduplicates move sequences, and broadcasts moves/transactional Quiz answers atomically.
 */

import { useState, useEffect, useRef, useCallback } from 'react';
import { MultiplayerRoom, QuizSyncedState } from '../types/multiplayer';
import { QuizQuestion } from '../services/gameAIEngine';
import { multiplayerSocket } from '../services/multiplayerSocket';
import {
  auth,
  subscribeToFirebaseAuthState,
  subscribeToGameRoom,
  pushFirestoreGameMove,
  pushFirestoreQuizAnswer,
  skipMultiplayerTurnOnTimeoutFirestore,
  buildUnifiedBoardAndMoveFields,
  buildRoomSeats,
  resolveTurnIndexFromUid,
  isBotPlayerId,
  isSameUserId,
} from '../lib/firebase';

const TURN_VALIDATED_ACTIONS = new Set([
  'TTT_MOVE',
  'LUDO_MOVE',
  'CHESS_MOVE',
  'SL_MOVE',
  'CARROM_MOVE',
  'SPIN_MOVE',
]);

const TURN_TIMER_GAMES = new Set([
  'tictactoe',
  'ludo',
  'chess',
  'snake_ladder',
  'carrom',
  'spin_wheel',
]);

const HUMAN_TURN_LIMIT_MS = 12000;

interface UseMultiplayerRoomOptions {
  activePlayerId: string;
  currentRoomRef: React.MutableRefObject<MultiplayerRoom | null>;
  setCurrentRoom: React.Dispatch<React.SetStateAction<MultiplayerRoom | null>>;
}

export function useMultiplayerRoom({
  activePlayerId,
  currentRoomRef,
  setCurrentRoom,
}: UseMultiplayerRoomOptions) {
  const [firebaseAuthUid, setFirebaseAuthUid] = useState<string | null>(
    () => auth.currentUser?.uid || null
  );
  const [turnSecondsLeft, setTurnSecondsLeft] = useState<number | null>(null);
  const [isHumanTurnTimerActive, setIsHumanTurnTimerActive] = useState(false);

  const firebaseAuthUidRef = useRef<string | null>(firebaseAuthUid);
  const activePlayerIdRef = useRef<string>(activePlayerId);
  const roomUnsubRef = useRef<(() => void) | null>(null);
  const roomMoveCounterRef = useRef<number>(0);
  const appliedMoveIdsRef = useRef<Set<string>>(new Set());
  const timeoutSkipLockRef = useRef<string | null>(null);
  const fallbackTurnStartRef = useRef<{ key: string; startedAt: number }>({
    key: '',
    startedAt: 0,
  });

  useEffect(() => {
    activePlayerIdRef.current = activePlayerId;
  }, [activePlayerId]);

  useEffect(() => {
    const unsub = subscribeToFirebaseAuthState((fbUser) => {
      const uid = fbUser?.uid || null;
      firebaseAuthUidRef.current = uid;
      setFirebaseAuthUid(uid);
    });
    return () => unsub();
  }, []);

  const detachRoomSubscription = useCallback(() => {
    if (roomUnsubRef.current) {
      roomUnsubRef.current();
      roomUnsubRef.current = null;
    }
    timeoutSkipLockRef.current = null;
    fallbackTurnStartRef.current = { key: '', startedAt: 0 };
    setTurnSecondsLeft(null);
    setIsHumanTurnTimerActive(false);
  }, []);

  const resetMoveTracking = useCallback(() => {
    roomMoveCounterRef.current = 0;
    appliedMoveIdsRef.current.clear();
    timeoutSkipLockRef.current = null;
  }, []);

  const markMoveIdApplied = useCallback((moveId: string): boolean => {
    if (!moveId) return true;
    if (appliedMoveIdsRef.current.has(moveId)) return false;
    appliedMoveIdsRef.current.add(moveId);
    if (appliedMoveIdsRef.current.size > 150) {
      const oldest = appliedMoveIdsRef.current.values().next().value;
      if (oldest) appliedMoveIdsRef.current.delete(oldest);
    }
    return true;
  }, []);

  const recordMoveSeq = useCallback((seq: number) => {
    if (Number.isFinite(seq) && seq > roomMoveCounterRef.current) {
      roomMoveCounterRef.current = seq;
    }
  }, []);

  /**
   * Synchronized 15-second turn countdown & atomic skip watchdog.
   * Only active when a live human seat (isBot === false) holds the turn
   * inside a turn-based multiplayer room with at least 2 seated players.
   */
  useEffect(() => {
    const tick = () => {
      const room = currentRoomRef.current;
      if (!room) {
        setTurnSecondsLeft(null);
        setIsHumanTurnTimerActive(false);
        return;
      }
      if (
        !TURN_TIMER_GAMES.has(room.gameId) ||
        room.status === 'finished' ||
        (room.status === 'waiting' && !room.isOpenGroup)
      ) {
        setTurnSecondsLeft(null);
        setIsHumanTurnTimerActive(false);
        return;
      }

      const seats =
        room.seats && room.seats.length > 0
          ? room.seats
          : buildRoomSeats(room.players, room.isBotMatch);
      if (seats.length < 2) {
        setTurnSecondsLeft(null);
        setIsHumanTurnTimerActive(false);
        return;
      }

      const turnUid = room.currentTurn || room.currentTurnUserId || seats[0]?.uid || '';
      if (!turnUid) {
        setTurnSecondsLeft(null);
        setIsHumanTurnTimerActive(false);
        return;
      }

      const turnIdx = resolveTurnIndexFromUid(seats, turnUid);
      const activeSeat = seats[turnIdx];
      if (!activeSeat || activeSeat.isBot || isBotPlayerId(activeSeat.uid)) {
        setTurnSecondsLeft(null);
        setIsHumanTurnTimerActive(false);
        return;
      }

      // Freeze countdown on Carrom while coins are actively in physics motion
      if (
        room.gameId === 'carrom' &&
        room.boardState &&
        typeof room.boardState === 'object' &&
        room.boardState.phase === 'shooting'
      ) {
        setTurnSecondsLeft(null);
        setIsHumanTurnTimerActive(false);
        return;
      }

      // Freeze countdown on Spin Wheel while wheel is mid-spin
      if (
        room.gameId === 'spin_wheel' &&
        room.boardState &&
        typeof room.boardState === 'object' &&
        room.boardState.isSpinning === true
      ) {
        setTurnSecondsLeft(null);
        setIsHumanTurnTimerActive(false);
        return;
      }

      const now = Date.now();
      let startedAt = Number(room.turnTimestamp || room.turnStartedAt || 0);
      const turnKey = `${room.roomCode}:${turnUid}:${room.lastMove?.moveId || ''}`;
      if (!startedAt || startedAt <= 0) {
        if (fallbackTurnStartRef.current.key !== turnKey) {
          fallbackTurnStartRef.current = { key: turnKey, startedAt: now };
        }
        startedAt = fallbackTurnStartRef.current.startedAt;
      }

      const elapsed = Math.max(0, now - startedAt);
      const remainingSec = Math.max(0, Math.min(12, Math.ceil((HUMAN_TURN_LIMIT_MS - elapsed) / 1000)));
      setIsHumanTurnTimerActive(true);
      setTurnSecondsLeft(remainingSec);

      const myId = activePlayerIdRef.current;
      const isTurnOwner = isSameUserId(turnUid, myId);
      const isHost = isSameUserId(seats[0]?.uid || room.hostId, myId);
      const isSeatedHuman = seats.some((s) => !s.isBot && isSameUserId(s.uid, myId));
      const shouldSkip =
        (isTurnOwner && elapsed >= HUMAN_TURN_LIMIT_MS) ||
        (isHost && elapsed >= HUMAN_TURN_LIMIT_MS + 700) ||
        (isSeatedHuman && elapsed >= HUMAN_TURN_LIMIT_MS + 1400);

      if (shouldSkip && startedAt > 0) {
        const lockKey = `${room.roomCode}:${turnUid}:${startedAt}`;
        if (timeoutSkipLockRef.current !== lockKey) {
          timeoutSkipLockRef.current = lockKey;
          void skipMultiplayerTurnOnTimeoutFirestore(room.roomCode, turnUid, startedAt).then(
            (res) => {
              if (!res.skipped && timeoutSkipLockRef.current === lockKey) {
                timeoutSkipLockRef.current = null;
              }
            }
          );
        }
      }
    };

    tick();
    const intervalId = window.setInterval(tick, 250);
    return () => window.clearInterval(intervalId);
  }, [currentRoomRef]);

  /**
   * Strict turn authorization guard across all multiplayer boards:
   * 1. Rejects waiting-seat spectators and non-seated players.
   * 2. Rejects actions while room is still 'waiting' or guest hasn't joined yet.
   * 3. Verifies room.currentTurnUserId / room.currentTurn / seats[turnIndex] matches activePlayerId AND expectedSeatPlayerId.
   */
  const isAuthorizedTurnActor = useCallback((expectedSeatPlayerId?: string): boolean => {
    const room = currentRoomRef.current;
    if (!room) return true;

    const myId = activePlayerIdRef.current;
    if (!myId) return false;
    if ((room.waitingPlayers || []).some((p) => isSameUserId(p.id, myId))) {
      return false;
    }
    const isMember =
      room.players.some((p) => isSameUserId(p.id, myId)) ||
      isSameUserId(room.hostId, myId) ||
      isSameUserId(room.guestId, myId) ||
      isSameUserId(room.player1Id, myId) ||
      isSameUserId(room.player2Id, myId);
    if (!isMember) {
      return false;
    }
    if (room.status === 'finished') {
      return false;
    }
    if (room.status === 'waiting' && !room.isOpenGroup) {
      return false;
    }
    if (
      !room.isOpenGroup &&
      !room.guest &&
      !room.guestId &&
      !room.player2Id &&
      room.players.length < 2
    ) {
      return false;
    }

    const seats =
      room.seats && room.seats.length > 0
        ? room.seats
        : buildRoomSeats(room.players, room.isBotMatch);
    const turnOwnerId =
      room.currentTurn ||
      room.currentTurnUserId ||
      (typeof room.turnIndex === 'number' && seats[room.turnIndex]?.uid) ||
      expectedSeatPlayerId ||
      room.hostId ||
      room.players[0]?.id ||
      room.player1Id ||
      '';
    if (!turnOwnerId) return false;
    if (expectedSeatPlayerId && !isSameUserId(turnOwnerId, expectedSeatPlayerId)) {
      return false;
    }
    if (!isSameUserId(turnOwnerId, myId)) {
      return false;
    }

    return true;
  }, [currentRoomRef]);

  const attachRoomSubscription = useCallback(
    (
      roomCode: string,
      onRoomUpdate: (room: MultiplayerRoom, moveAction?: string) => void,
      onRoomDeleted?: () => void
    ) => {
      detachRoomSubscription();
      resetMoveTracking();

      roomUnsubRef.current = subscribeToGameRoom(
        roomCode,
        (room, moveAction) => {
          onRoomUpdate(room, moveAction);
        },
        () => {
          onRoomDeleted?.();
        }
      );
    },
    [detachRoomSubscription, resetMoveTracking]
  );

  const broadcastRoomMove = useCallback(
    (
      moveAction: string,
      newGameState: Record<string, any>,
      nextTurnId?: string,
      status: 'playing' | 'active' | 'in_game' | 'finished' = 'playing',
      options?: {
        bypassTurnGuard?: boolean;
        actorIdOverride?: string;
        scores?: Record<string, number>;
        winnerId?: string | null;
        isDraw?: boolean;
      }
    ): boolean => {
      const room = currentRoomRef.current;
      if (!room) return false;

      if (!options?.bypassTurnGuard && TURN_VALIDATED_ACTIONS.has(moveAction)) {
        if (!isAuthorizedTurnActor()) {
          return false;
        }
      }

      const nextSeq = roomMoveCounterRef.current + 1;
      roomMoveCounterRef.current = nextSeq;
      const myId = activePlayerIdRef.current;
      const actorId =
        options?.actorIdOverride ||
        (typeof newGameState?.byPlayerId === 'string' && newGameState.byPlayerId
          ? newGameState.byPlayerId
          : myId);
      const liveFbUid = auth.currentUser?.uid || firebaseAuthUidRef.current || null;
      const moveId =
        typeof newGameState?.moveId === 'string' && newGameState.moveId
          ? newGameState.moveId
          : `${actorId}_${nextSeq}_${Math.random().toString(36).slice(2, 6)}`;
      const moveTimestamp =
        typeof newGameState?.timestamp === 'number' && Number.isFinite(newGameState.timestamp)
          ? newGameState.timestamp
          : Date.now();

      const stampedState = {
        ...newGameState,
        moveSeq: nextSeq,
        moveId,
        timestamp: moveTimestamp,
        byPlayerId: actorId,
        ...(liveFbUid ? { byAuthUid: liveFbUid } : {}),
      };
      const resolvedNextTurn = String(nextTurnId || '');
      const normalizedStatus: 'playing' | 'finished' =
        status === 'finished' ? 'finished' : 'playing';
      const unified = buildUnifiedBoardAndMoveFields(stampedState, moveAction, actorId);
      const seats =
        room.seats && room.seats.length > 0
          ? room.seats
          : buildRoomSeats(room.players, room.isBotMatch);
      const nextTurnIndex = resolveTurnIndexFromUid(seats, resolvedNextTurn);

      const optimisticRoom: MultiplayerRoom = {
        ...room,
        seats,
        currentTurn: resolvedNextTurn,
        currentTurnUserId: resolvedNextTurn,
        turnUid: resolvedNextTurn,
        turnIndex: nextTurnIndex,
        currentTurnIndex: nextTurnIndex,
        turnStartedAt: moveTimestamp,
        turnTimestamp: moveTimestamp,
        lastMoveAt: moveTimestamp,
        ...(options?.scores ? { scores: options.scores } : {}),
        ...(options?.winnerId !== undefined
          ? { winnerId: options.winnerId, winnerUid: options.winnerId }
          : {}),
        ...(options?.isDraw !== undefined ? { isDraw: options.isDraw } : {}),
        status: normalizedStatus,
        gameState: stampedState,
        boardState: unified.boardState,
        diceRoll: unified.diceRoll,
        diceValue: unified.diceValue,
        pieces: unified.pieces,
        lastMove: unified.lastMove,
        lastUpdated: Date.now(),
      };

      currentRoomRef.current = optimisticRoom;
      setCurrentRoom((prev) =>
        prev && prev.roomCode === room.roomCode ? optimisticRoom : prev
      );

      multiplayerSocket.sendMove(room.roomCode, moveAction, stampedState, nextTurnId);
      pushFirestoreGameMove(room.roomCode, moveAction, stampedState, nextTurnId, normalizedStatus, {
        scores: options?.scores,
        winnerId: options?.winnerId,
        isDraw: options?.isDraw,
      }).catch(() => {});
      return true;
    },
    [currentRoomRef, isAuthorizedTurnActor, setCurrentRoom]
  );

  const submitQuizAnswer = useCallback(
    async (params: {
      questionIndex: number;
      optionIndex: number | null;
      nextScore: number;
      questions: QuizQuestion[];
      source: 'ai' | 'curated-70-30';
      questionSeed?: number;
    }): Promise<QuizSyncedState | null> => {
      const room = currentRoomRef.current;
      if (!room) return null;
      const myId = activePlayerIdRef.current;
      const nextSeq = roomMoveCounterRef.current + 1;
      roomMoveCounterRef.current = nextSeq;
      const moveId = `${myId}_quiz_${nextSeq}_${Math.random().toString(36).slice(2, 6)}`;
      appliedMoveIdsRef.current.add(moveId);

      const updated = await pushFirestoreQuizAnswer(room.roomCode, {
        actorId: myId,
        questionIndex: params.questionIndex,
        selectedOption: params.optionIndex,
        newPlayerScore: params.nextScore,
        questions: params.questions,
        source: params.source,
        questionSeed: params.questionSeed,
        moveId,
        moveSeq: nextSeq,
      });
      if (updated?.moveId) {
        markMoveIdApplied(updated.moveId);
      }
      if (typeof updated?.moveSeq === 'number') {
        recordMoveSeq(updated.moveSeq);
      }
      return updated;
    },
    [currentRoomRef, markMoveIdApplied, recordMoveSeq]
  );

  useEffect(() => {
    return () => {
      detachRoomSubscription();
    };
  }, [detachRoomSubscription]);

  return {
    firebaseAuthUid,
    turnSecondsLeft,
    isHumanTurnTimerActive,
    roomMoveCounterRef,
    isAuthorizedTurnActor,
    attachRoomSubscription,
    detachRoomSubscription,
    resetMoveTracking,
    markMoveIdApplied,
    recordMoveSeq,
    broadcastRoomMove,
    submitQuizAnswer,
  };
}
