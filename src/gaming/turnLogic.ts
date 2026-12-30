// @LOCKED-CORE: DO NOT MODIFY EXISTING LOGIC OR LAYOUT
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Pure Atomic Turn & AI Watchdog Logic for Ludo, Carrom, Chess, and Quiz Battle
 * Uses Firestore `runTransaction` via `commitAtomicTurnAction` on `game_rooms/{roomCode}`.
 * Guarantees zero deadlocks on 1000ms AI Bot turns and 12s Human Turn Timeouts.
 */

import {
  applyChessMoveToBoard,
  chooseLudoAIToken,
  getChessAIMove,
  getChessGameStatus,
  getLegalLudoTokenIndices,
  getLegalMovesForSquare,
  getPieceColor,
  getQuizAIMove,
  LUDO_SAFE_GLOBAL_INDICES,
  ludoLocalToGlobal,
} from '../services/gameAIEngine';
import { LUDO_COLORS } from '../components/games/LudoBoard';
import { BOT_UID, GameRoomDoc } from './types';
import {
  cellsToChessMatrix,
  chessMatrixToCells,
  commitAtomicTurnAction,
  readLudoTokensMatrix,
  writeLudoTokensMap,
} from './roomService';

function getLudoSeatSlotForTurnIndex(room: GameRoomDoc, turnIdx: number): 0 | 1 | 2 | 3 {
  if (room.seats.length <= 2) {
    return turnIdx === 0 ? 0 : 2; // Opposite corners Red (0) & Yellow (2)
  }
  return ((turnIdx % 4) as 0 | 1 | 2 | 3);
}

function advanceTurnMeta(room: GameRoomDoc, keepCurrentTurn: boolean) {
  const count = Math.max(1, room.seats.length);
  const curIdx = Math.min(count - 1, Math.max(0, room.currentTurnIndex));
  const nextTurnIndex = keepCurrentTurn ? curIdx : (curIdx + 1) % count;
  const nextTurnUid = room.seats[nextTurnIndex]?.uid || room.hostUid;
  const prevTurnNumber = Math.max(1, Number(room.turnNumber || 1));
  const prevRoundNumber = Math.max(1, Number(room.roundNumber || 1));
  const turnNumber = prevTurnNumber + 1;
  const roundNumber =
    !keepCurrentTurn && nextTurnIndex === 0 ? prevRoundNumber + 1 : prevRoundNumber;
  return {
    currentTurnIndex: nextTurnIndex,
    currentTurnUid: nextTurnUid,
    turnNumber,
    roundNumber,
  };
}

// ============================================================================
// 1. LUDO ATOMIC ACTIONS
// ============================================================================

export async function rollLudoDiceForRoom(roomCode: string, actorUid: string): Promise<void> {
  const roll = Math.floor(Math.random() * 6) + 1;
  await commitAtomicTurnAction(roomCode, (room, nowMs) => {
    if (room.status !== 'playing') return null;
    const seat = room.seats[room.currentTurnIndex];
    if (!seat || seat.uid !== actorUid) return null;
    const bs = room.boardState || {};
    if (bs.phase === 'select') return null;

    const tokens = readLudoTokensMatrix(bs.tokens);
    const ludoCorner = getLudoSeatSlotForTurnIndex(room, room.currentTurnIndex);
    const sixes = roll === 6 ? Number(bs.consecutiveSixes || 0) + 1 : 0;
    const nextTurnIdx = (room.currentTurnIndex + 1) % Math.max(1, room.seats.length);
    const prevLog: string[] = Array.isArray(bs.log) ? bs.log : [];

    if (sixes >= 3) {
      const msg = `${seat.name} rolled three 6s — turn passed!`;
      return {
        ...advanceTurnMeta(room, false),
        phase: 'playing',
        turnStartedAt: nowMs,
        diceValue: roll,
        lastActionText: msg,
        lastMove: { type: 'roll_skip', uid: actorUid, roll, ts: nowMs },
        boardState: {
          ...bs,
          tokens: writeLudoTokensMap(tokens),
          phase: 'roll',
          legalTokens: [],
          consecutiveSixes: 0,
          log: [msg, ...prevLog.slice(0, 5)],
        },
      };
    }

    const legal = getLegalLudoTokenIndices(tokens[ludoCorner], roll);
    if (legal.length === 0) {
      const msg = `${seat.name} rolled ${roll} (no legal move).`;
      return {
        ...advanceTurnMeta(room, false),
        phase: 'playing',
        turnStartedAt: nowMs,
        diceValue: roll,
        lastActionText: msg,
        lastMove: { type: 'roll_pass', uid: actorUid, roll, ts: nowMs },
        boardState: {
          ...bs,
          tokens: writeLudoTokensMap(tokens),
          phase: 'roll',
          legalTokens: [],
          consecutiveSixes: 0,
          log: [msg, ...prevLog.slice(0, 5)],
        },
      };
    }

    // Auto-move immediately if only 1 legal move (or all legal tokens in yard)
    const allInYard = legal.every((idx) => tokens[ludoCorner][idx] === -1);
    if (legal.length === 1 || allInYard) {
      return applyLudoMovePatch(room, seat.name, seat.uid, ludoCorner, legal[0], roll, sixes, nowMs);
    }

    const msg = `${seat.name} rolled ${roll}! Pick a glowing token.`;
    return {
      diceValue: roll,
      turnStartedAt: nowMs,
      lastActionText: msg,
      boardState: {
        ...bs,
        tokens: writeLudoTokensMap(tokens),
        phase: 'select',
        legalTokens: legal,
        consecutiveSixes: sixes,
        log: [msg, ...prevLog.slice(0, 5)],
      },
    };
  });
}

export async function moveLudoTokenForRoom(
  roomCode: string,
  actorUid: string,
  tokenIdx: number
): Promise<void> {
  await commitAtomicTurnAction(roomCode, (room, nowMs) => {
    if (room.status !== 'playing') return null;
    const seat = room.seats[room.currentTurnIndex];
    if (!seat || seat.uid !== actorUid) return null;
    const bs = room.boardState || {};
    if (bs.phase !== 'select') return null;
    const legal: number[] = Array.isArray(bs.legalTokens) ? bs.legalTokens : [];
    if (!legal.includes(tokenIdx)) return null;
    const roll = Number(room.diceValue || 1);
    const ludoCorner = getLudoSeatSlotForTurnIndex(room, room.currentTurnIndex);
    return applyLudoMovePatch(
      room,
      seat.name,
      seat.uid,
      ludoCorner,
      tokenIdx,
      roll,
      Number(bs.consecutiveSixes || 0),
      nowMs
    );
  });
}

function applyLudoMovePatch(
  room: GameRoomDoc,
  actorName: string,
  actorUid: string,
  ludoCorner: 0 | 1 | 2 | 3,
  tokenIdx: number,
  roll: number,
  sixes: number,
  nowMs: number
): Partial<GameRoomDoc> {
  const bs = room.boardState || {};
  const tokens = readLudoTokensMatrix(bs.tokens);
  const prevPos = tokens[ludoCorner][tokenIdx];
  const nextPos = prevPos === -1 ? 0 : prevPos + roll;
  tokens[ludoCorner][tokenIdx] = nextPos;

  let capturedColor = '';
  const globalSq = ludoLocalToGlobal(ludoCorner, nextPos);
  if (globalSq !== null && !LUDO_SAFE_GLOBAL_INDICES.has(globalSq)) {
    for (let opp = 0; opp < 4; opp++) {
      if (opp === ludoCorner) continue;
      tokens[opp].forEach((opPos, oIdx) => {
        if (ludoLocalToGlobal(opp, opPos) === globalSq) {
          tokens[opp][oIdx] = -1;
          capturedColor = LUDO_COLORS[opp]?.name || 'Opponent';
        }
      });
    }
  }

  const hasWon = tokens[ludoCorner].every((p) => p === 56);
  const prevLog: string[] = Array.isArray(bs.log) ? bs.log : [];
  const moveMsg =
    prevPos === -1
      ? `${actorName} rolled 6 → Token #${tokenIdx + 1} entered play!`
      : nextPos === 56
      ? `${actorName} Token #${tokenIdx + 1} reached Home!`
      : `${actorName} rolled ${roll} → moved #${tokenIdx + 1}${capturedColor ? ` (Captured ${capturedColor}!)` : ''}`;

  const nextScores = { ...(room.scores || {}) };
  room.seats.forEach((s, idx) => {
    const corner = getLudoSeatSlotForTurnIndex(room, idx);
    nextScores[s.uid] = tokens[corner].filter((p) => p === 56).length;
  });

  if (hasWon) {
    return {
      status: 'finished',
      winnerUid: actorUid,
      diceValue: roll,
      scores: nextScores,
      turnStartedAt: nowMs,
      lastActionText: `${actorName} won Ludo!`,
      boardState: {
        ...bs,
        tokens: writeLudoTokensMap(tokens),
        phase: 'finished',
        legalTokens: [],
        consecutiveSixes: 0,
        log: [`${actorName} won Ludo!`, ...prevLog.slice(0, 5)],
      },
    };
  }

  const bonusRoll = roll === 6 || Boolean(capturedColor) || nextPos === 56;
  const turnMeta = advanceTurnMeta(room, bonusRoll);

  return {
    ...turnMeta,
    phase: 'playing',
    turnStartedAt: nowMs,
    diceValue: roll,
    scores: nextScores,
    lastActionText: bonusRoll ? `${moveMsg} (Bonus roll!)` : moveMsg,
    lastMove: { type: 'move', uid: actorUid, tokenIdx, roll, nextPos, bonusRoll, ts: nowMs },
    boardState: {
      ...bs,
      tokens: writeLudoTokensMap(tokens),
      phase: 'roll',
      legalTokens: [],
      consecutiveSixes: bonusRoll && roll === 6 ? sixes : 0,
      log: [moveMsg, ...prevLog.slice(0, 5)],
    },
  };
}

export async function executeLudoBotOrAutoTurn(room: GameRoomDoc): Promise<void> {
  await commitAtomicTurnAction(room.roomCode, (live, nowMs) => {
    if (live.status !== 'playing') return null;
    const seat = live.seats[live.currentTurnIndex];
    if (!seat) return null;
    const bs = live.boardState || {};
    const tokens = readLudoTokensMatrix(bs.tokens);
    const ludoCorner = getLudoSeatSlotForTurnIndex(live, live.currentTurnIndex);

    if (bs.phase === 'select' && Array.isArray(bs.legalTokens) && bs.legalTokens.length > 0) {
      const roll = Number(live.diceValue || 1);
      const chosen =
        chooseLudoAIToken(tokens, ludoCorner, roll, live.difficulty) ?? bs.legalTokens[0];
      return applyLudoMovePatch(
        live,
        seat.name,
        seat.uid,
        ludoCorner,
        chosen,
        roll,
        Number(bs.consecutiveSixes || 0),
        nowMs
      );
    }

    const roll = Math.floor(Math.random() * 6) + 1;
    const sixes = roll === 6 ? Number(bs.consecutiveSixes || 0) + 1 : 0;
    const nextTurnIdx = (live.currentTurnIndex + 1) % Math.max(1, live.seats.length);
    const prevLog: string[] = Array.isArray(bs.log) ? bs.log : [];

    if (sixes >= 3) {
      const msg = `${seat.name} rolled three 6s — turn skipped.`;
      return {
        ...advanceTurnMeta(live, false),
        phase: 'playing',
        turnStartedAt: nowMs,
        diceValue: roll,
        lastActionText: msg,
        lastMove: { type: 'roll_skip', uid: seat.uid, roll, ts: nowMs },
        boardState: {
          ...bs,
          tokens: writeLudoTokensMap(tokens),
          phase: 'roll',
          legalTokens: [],
          consecutiveSixes: 0,
          log: [msg, ...prevLog.slice(0, 5)],
        },
      };
    }

    const tokenChoice = chooseLudoAIToken(tokens, ludoCorner, roll, live.difficulty);
    if (tokenChoice === null) {
      const msg = `${seat.name} rolled ${roll} (no legal move).`;
      return {
        ...advanceTurnMeta(live, false),
        phase: 'playing',
        turnStartedAt: nowMs,
        diceValue: roll,
        lastActionText: msg,
        lastMove: { type: 'roll_pass', uid: seat.uid, roll, ts: nowMs },
        boardState: {
          ...bs,
          tokens: writeLudoTokensMap(tokens),
          phase: 'roll',
          legalTokens: [],
          consecutiveSixes: 0,
          log: [msg, ...prevLog.slice(0, 5)],
        },
      };
    }

    return applyLudoMovePatch(live, seat.name, seat.uid, ludoCorner, tokenChoice, roll, sixes, nowMs);
  });
}

// ============================================================================
// 2. CHESS ATOMIC ACTIONS
// ============================================================================

export async function moveChessPieceForRoom(
  roomCode: string,
  actorUid: string,
  from: [number, number],
  to: [number, number]
): Promise<boolean> {
  const res = await commitAtomicTurnAction(roomCode, (room, nowMs) => {
    if (room.status !== 'playing') return null;
    const seat = room.seats[room.currentTurnIndex];
    if (!seat || seat.uid !== actorUid) return null;

    const myColor: 'white' | 'black' = room.currentTurnIndex === 0 ? 'white' : 'black';
    const bs = room.boardState || {};
    const board = cellsToChessMatrix(bs.cells ?? bs.board);
    const legal = getLegalMovesForSquare(board, from[0], from[1], myColor);
    const chosen = legal.find((m) => m.to[0] === to[0] && m.to[1] === to[1]);
    if (!chosen) return null;

    const nextBoard = applyChessMoveToBoard(board, chosen);
    const nextColor: 'white' | 'black' = myColor === 'white' ? 'black' : 'white';
    const nextStatus = getChessGameStatus(nextBoard, nextColor);
    const files = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    const notation = `${seat.name}: ${chosen.piece} ${files[from[1]]}${8 - from[0]}→${files[to[1]]}${8 - to[0]}${
      chosen.captured ? ` x${chosen.captured}` : ''
    }${nextStatus === 'checkmate' ? ' #' : nextStatus === 'check' ? ' +' : ''}`;
    const prevCaptured = bs.captured || { white: [], black: [] };
    const nextCaptured = chosen.captured
      ? {
          white: myColor === 'white' ? [...(prevCaptured.white || []), chosen.captured] : prevCaptured.white || [],
          black: myColor === 'black' ? [...(prevCaptured.black || []), chosen.captured] : prevCaptured.black || [],
        }
      : prevCaptured;

    const prevLog: string[] = Array.isArray(bs.log) ? bs.log : [];
    const isFinished = nextStatus === 'checkmate' || nextStatus === 'stalemate';
    const nextTurnIdx = (room.currentTurnIndex + 1) % Math.max(1, room.seats.length);

    const turnMeta = advanceTurnMeta(room, false);
    const moveRecord = { from, to, piece: chosen.piece, captured: chosen.captured || null };

    return {
      ...(isFinished
        ? {
            status: 'finished' as const,
            phase: 'finished' as const,
            winnerUid: nextStatus === 'checkmate' ? actorUid : null,
            isDraw: nextStatus === 'stalemate',
          }
        : { ...turnMeta, phase: 'playing' as const }),
      turnStartedAt: nowMs,
      lastActionText: notation,
      lastMove: moveRecord,
      boardState: {
        cells: chessMatrixToCells(nextBoard),
        turn: nextColor,
        status: nextStatus,
        lastMove: moveRecord,
        captured: nextCaptured,
        log: [notation, ...prevLog.slice(0, 6)],
      },
    };
  });
  return Boolean(res);
}

export async function executeChessBotOrAutoTurn(room: GameRoomDoc): Promise<void> {
  await commitAtomicTurnAction(room.roomCode, (live, nowMs) => {
    if (live.status !== 'playing') return null;
    const seat = live.seats[live.currentTurnIndex];
    if (!seat) return null;
    const bs = live.boardState || {};
    const board = cellsToChessMatrix(bs.cells ?? bs.board);
    const color: 'white' | 'black' = live.currentTurnIndex === 0 ? 'white' : 'black';

    let picked = color === 'black' ? getChessAIMove(board, live.difficulty) : null;
    if (!picked) {
      // Find all legal moves for White when auto-playing on 12s timeout
      const allMoves = [];
      for (let r = 0; r < 8; r++) {
        for (let c = 0; c < 8; c++) {
          if (getPieceColor(board[r]?.[c] || null) === color) {
            allMoves.push(...getLegalMovesForSquare(board, r, c, color));
          }
        }
      }
      if (allMoves.length === 0) return null;
      allMoves.sort((a, b) => b.score - a.score);
      picked = allMoves[0];
    }

    const nextBoard = applyChessMoveToBoard(board, picked);
    const nextColor: 'white' | 'black' = color === 'white' ? 'black' : 'white';
    const nextStatus = getChessGameStatus(nextBoard, nextColor);
    const files = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    const notation = `${seat.name}: ${picked.piece} ${files[picked.from[1]]}${8 - picked.from[0]}→${
      files[picked.to[1]]
    }${8 - picked.to[0]}${picked.captured ? ` x${picked.captured}` : ''}`;
    const prevCaptured = bs.captured || { white: [], black: [] };
    const nextCaptured = picked.captured
      ? {
          white: color === 'white' ? [...(prevCaptured.white || []), picked.captured] : prevCaptured.white || [],
          black: color === 'black' ? [...(prevCaptured.black || []), picked.captured] : prevCaptured.black || [],
        }
      : prevCaptured;

    const prevLog: string[] = Array.isArray(bs.log) ? bs.log : [];
    const isFinished = nextStatus === 'checkmate' || nextStatus === 'stalemate';
    const nextTurnIdx = (live.currentTurnIndex + 1) % Math.max(1, live.seats.length);

    const turnMeta = advanceTurnMeta(live, false);
    const moveRecord = {
      from: picked.from,
      to: picked.to,
      piece: picked.piece,
      captured: picked.captured || null,
    };

    return {
      ...(isFinished
        ? {
            status: 'finished' as const,
            phase: 'finished' as const,
            winnerUid: nextStatus === 'checkmate' ? seat.uid : null,
            isDraw: nextStatus === 'stalemate',
          }
        : { ...turnMeta, phase: 'playing' as const }),
      turnStartedAt: nowMs,
      lastActionText: notation,
      lastMove: moveRecord,
      boardState: {
        cells: chessMatrixToCells(nextBoard),
        turn: nextColor,
        status: nextStatus,
        lastMove: moveRecord,
        captured: nextCaptured,
        log: [notation, ...prevLog.slice(0, 6)],
      },
    };
  });
}

// ============================================================================
// 3. CARROM ATOMIC ACTIONS & SMART BOT SHOT
// ============================================================================

export async function commitCarromShotResult(params: {
  roomCode: string;
  actorUid: string;
  shotId?: string;
  nextCoins: Array<{
    id: string;
    x: number;
    y: number;
    vx: number;
    vy: number;
    r: number;
    type: 'white' | 'black' | 'queen';
    pocketed: boolean;
  }>;
  pointsAdded: number;
  pocketedThisShot: number;
  queenPocketedNow: boolean;
  foul: boolean;
  actionLog: string;
}): Promise<void> {
  await commitAtomicTurnAction(params.roomCode, (room, nowMs) => {
    if (room.status !== 'playing') return null;
    const seat = room.seats.find((s) => s.uid === room.currentTurnUid) || room.seats[room.currentTurnIndex];
    if (!seat || seat.uid !== params.actorUid) return null;

    const bs = room.boardState || {};
    // Idempotency guard: ignore duplicate commits for the same shotId
    if (params.shotId && bs.lastShotId === params.shotId) {
      return null;
    }

    const nextScores = { ...(room.scores || {}) };
    const prevPts = Number(nextScores[params.actorUid] || 0);
    let totalGain = params.pointsAdded - (params.foul ? 5 : 0);

    let queenHolder = String(bs.queenHolder || '');
    let queenPendingUid = String(bs.queenPendingUid || '');

    if (params.queenPocketedNow && !queenHolder) {
      queenPendingUid = params.actorUid;
      if (params.pocketedThisShot > 0 && !params.foul) {
        queenHolder = params.actorUid;
        queenPendingUid = '';
        totalGain += 30;
      }
    } else if (queenPendingUid === params.actorUid) {
      if (params.pocketedThisShot > 0 && !params.foul) {
        queenHolder = params.actorUid;
        queenPendingUid = '';
        totalGain += 30;
      } else {
        // Cover failed: return Queen to center
        queenPendingUid = '';
        const q = params.nextCoins.find((c) => c.type === 'queen');
        if (q) {
          q.pocketed = false;
          q.x = 170;
          q.y = 170;
        }
      }
    }

    nextScores[params.actorUid] = Math.max(0, prevPts + totalGain);
    const remainingNormal = params.nextCoins.filter((c) => !c.pocketed && c.type !== 'queen');
    const isFinished = remainingNormal.length === 0;

    let winnerUid: string | null = null;
    let isDraw = false;
    if (isFinished) {
      const sorted = [...room.seats].sort(
        (a, b) => (nextScores[b.uid] || 0) - (nextScores[a.uid] || 0)
      );
      if (
        sorted.length >= 2 &&
        (nextScores[sorted[0].uid] || 0) === (nextScores[sorted[1].uid] || 0)
      ) {
        isDraw = true;
      } else {
        winnerUid = sorted[0]?.uid || params.actorUid;
      }
    }

    // Bonus / cover turn if active player pocketed a coin OR cleanly pocketed the Queen (no foul)
    const keepTurn = (params.pocketedThisShot > 0 || (params.queenPocketedNow && !queenHolder)) && !params.foul;
    const turnMeta = advanceTurnMeta(room, keepTurn);
    const prevLog: string[] = Array.isArray(bs.log) ? bs.log : [];

    return {
      ...(isFinished
        ? { status: 'finished' as const, phase: 'finished' as const, winnerUid, isDraw }
        : { ...turnMeta, phase: 'playing' as const }),
      scores: nextScores,
      turnStartedAt: nowMs,
      liveInput: null,
      lastMove: {
        type: 'carrom_shot',
        uid: params.actorUid,
        shotId: params.shotId || '',
        pocketedThisShot: params.pocketedThisShot,
        queenPocketedNow: params.queenPocketedNow,
        foul: params.foul,
        keepTurn,
        ts: nowMs,
      },
      lastActionText: params.actionLog,
      boardState: {
        coins: params.nextCoins,
        queenHolder,
        queenPendingUid,
        lastShotId: params.shotId || '',
        log: [params.actionLog, ...prevLog.slice(0, 5)],
      },
    };
  });
}

export async function executeCarromBotOrAutoTurn(room: GameRoomDoc): Promise<void> {
  await commitAtomicTurnAction(room.roomCode, (live, nowMs) => {
    if (live.status !== 'playing') return null;
    const seat = live.seats[live.currentTurnIndex];
    if (!seat) return null;
    const bs = live.boardState || {};
    const coins: Array<{
      id: string;
      x: number;
      y: number;
      vx: number;
      vy: number;
      r: number;
      type: 'white' | 'black' | 'queen';
      pocketed: boolean;
    }> = Array.isArray(bs.coins) ? bs.coins.map((c: any) => ({ ...c, vx: Number(c.vx || 0), vy: Number(c.vy || 0) })) : [];

    const activeTargets = coins.filter((c) => !c.pocketed && c.type !== 'queen');
    const nextScores = { ...(live.scores || {}) };
    const nextTurnIdx = (live.currentTurnIndex + 1) % Math.max(1, live.seats.length);
    const prevLog: string[] = Array.isArray(bs.log) ? bs.log : [];

    // If AI Bot seat, simulate a realistic shot (60% sink chance on medium, 75% on hard)
    if (seat.isBot && activeTargets.length > 0) {
      const sinkOdds = live.difficulty === 'hard' ? 0.78 : live.difficulty === 'easy' ? 0.45 : 0.62;
      if (Math.random() < sinkOdds) {
        const target = activeTargets[Math.floor(Math.random() * activeTargets.length)];
        target.pocketed = true;
        const pts = target.type === 'black' || target.type === 'white' ? 10 : 30;
        nextScores[seat.uid] = Number(nextScores[seat.uid] || 0) + pts;
        const remaining = coins.filter((c) => !c.pocketed && c.type !== 'queen');
        const msg = `${seat.name} pocketed a ${target.type} coin (+${pts} pts)!`;
        if (remaining.length === 0) {
          const sorted = [...live.seats].sort((a, b) => (nextScores[b.uid] || 0) - (nextScores[a.uid] || 0));
          return {
            status: 'finished',
            phase: 'finished',
            winnerUid: sorted[0]?.uid || seat.uid,
            scores: nextScores,
            turnStartedAt: nowMs,
            liveInput: null,
            lastActionText: msg,
            boardState: { ...bs, coins, log: [msg, ...prevLog.slice(0, 5)] },
          };
        }
        // Keep bot turn briefly (next watchdog fires in 1s)
        return {
          ...advanceTurnMeta(live, true),
          phase: 'playing',
          scores: nextScores,
          turnStartedAt: nowMs,
          liveInput: null,
          lastActionText: msg,
          boardState: { ...bs, coins, log: [msg, ...prevLog.slice(0, 5)] },
        };
      }
      const missMsg = `${seat.name} took a shot — your turn!`;
      return {
        ...advanceTurnMeta(live, false),
        phase: 'playing',
        turnStartedAt: nowMs,
        liveInput: null,
        lastActionText: missMsg,
        boardState: { ...bs, coins, log: [missMsg, ...prevLog.slice(0, 5)] },
      };
    }

    // Human timeout auto-pass
    const timeoutMsg = `${seat.name} timed out (12s) — turn passed.`;
    return {
      ...advanceTurnMeta(live, false),
      phase: 'playing',
      turnStartedAt: nowMs,
      liveInput: null,
      lastActionText: timeoutMsg,
      boardState: { ...bs, coins, log: [timeoutMsg, ...prevLog.slice(0, 5)] },
    };
  });
}

// ============================================================================
// 4. QUIZ BATTLE ATOMIC ACTIONS
// ============================================================================

export async function submitQuizAnswerForRoom(
  roomCode: string,
  actorUid: string,
  questionIdx: number,
  chosenOption: number,
  speedBonus: number
): Promise<void> {
  await commitAtomicTurnAction(roomCode, (room, nowMs) => {
    if (room.status !== 'playing') return null;
    const bs = room.boardState || {};
    const curIdx = Number(bs.index || 0);
    if (curIdx !== questionIdx) return null;
    const questions = Array.isArray(bs.questions) ? bs.questions : [];
    const currQ = questions[curIdx];
    if (!currQ) return null;

    const answersByQ = { ...(bs.answersByQ || {}) };
    const qAnswers = { ...(answersByQ[String(curIdx)] || {}) };
    if (qAnswers[actorUid] !== undefined) return null;

    qAnswers[actorUid] = chosenOption;
    answersByQ[String(curIdx)] = qAnswers;

    const nextScores = { ...(room.scores || {}) };
    if (chosenOption === currQ.answer) {
      nextScores[actorUid] = Number(nextScores[actorUid] || 0) + 100 + Math.max(0, speedBonus);
    }

    const allSeatsAnswered = room.seats.every((s) => qAnswers[s.uid] !== undefined);
    const botSeat = room.seats.find((s) => s.isBot);
    const nextTurnIndex =
      botSeat && qAnswers[botSeat.uid] === undefined
        ? room.seats.findIndex((s) => s.uid === botSeat.uid)
        : 0;

    if (!allSeatsAnswered) {
      return {
        currentTurnIndex: nextTurnIndex >= 0 ? nextTurnIndex : 0,
        scores: nextScores,
        turnStartedAt: nowMs,
        boardState: { ...bs, answersByQ },
      };
    }

    const nextIdx = curIdx + 1;
    if (nextIdx >= questions.length) {
      const sorted = [...room.seats].sort((a, b) => (nextScores[b.uid] || 0) - (nextScores[a.uid] || 0));
      const isDraw =
        sorted.length >= 2 &&
        (nextScores[sorted[0].uid] || 0) === (nextScores[sorted[1].uid] || 0);
      return {
        status: 'finished',
        winnerUid: isDraw ? null : sorted[0]?.uid || actorUid,
        isDraw,
        scores: nextScores,
        turnStartedAt: nowMs,
        lastActionText: 'Quiz Battle Complete!',
        boardState: { ...bs, answersByQ, index: curIdx },
      };
    }

    return {
      currentTurnIndex: 0,
      currentTurnUid: room.seats[0]?.uid || room.hostUid,
      turnNumber: Math.max(1, Number(room.turnNumber || 1)) + 1,
      roundNumber: nextIdx + 1,
      phase: 'playing',
      scores: nextScores,
      turnStartedAt: nowMs,
      lastActionText: `Question ${nextIdx + 1} of ${questions.length}`,
      boardState: { ...bs, answersByQ, index: nextIdx, questionStartedAt: nowMs },
    };
  });
}

export async function executeQuizBotOrAutoTurn(room: GameRoomDoc): Promise<void> {
  const bs = room.boardState || {};
  const curIdx = Number(bs.index || 0);
  const questions = Array.isArray(bs.questions) ? bs.questions : [];
  const currQ = questions[curIdx];
  if (!currQ) return;

  const seat = room.seats[room.currentTurnIndex];
  if (seat?.isBot) {
    const aiPick = getQuizAIMove(currQ.answer, currQ.options.length, room.difficulty);
    await submitQuizAnswerForRoom(room.roomCode, BOT_UID, curIdx, aiPick.choice, aiPick.choice === currQ.answer ? 15 : 0);
    return;
  }

  // On 12s human countdown expiry, record -1 (no answer) for any unanswered human seats and advance!
  await commitAtomicTurnAction(room.roomCode, (live, nowMs) => {
    if (live.status !== 'playing') return null;
    const liveBs = live.boardState || {};
    const liveIdx = Number(liveBs.index || 0);
    if (liveIdx !== curIdx) return null;
    const liveQs = Array.isArray(liveBs.questions) ? liveBs.questions : [];
    const answersByQ = { ...(liveBs.answersByQ || {}) };
    const qAnswers = { ...(answersByQ[String(liveIdx)] || {}) };

    live.seats.forEach((s) => {
      if (qAnswers[s.uid] === undefined) {
        if (s.isBot) {
          const aiPick = getQuizAIMove(currQ.answer, currQ.options.length, live.difficulty);
          qAnswers[s.uid] = aiPick.choice;
        } else {
          qAnswers[s.uid] = -1;
        }
      }
    });
    answersByQ[String(liveIdx)] = qAnswers;

    const nextIdx = liveIdx + 1;
    if (nextIdx >= liveQs.length) {
      const sorted = [...live.seats].sort(
        (a, b) => (live.scores[b.uid] || 0) - (live.scores[a.uid] || 0)
      );
      const isDraw =
        sorted.length >= 2 &&
        (live.scores[sorted[0].uid] || 0) === (live.scores[sorted[1].uid] || 0);
      return {
        status: 'finished',
        winnerUid: isDraw ? null : sorted[0]?.uid || null,
        isDraw,
        turnStartedAt: nowMs,
        lastActionText: 'Quiz Battle Complete!',
        boardState: { ...liveBs, answersByQ },
      };
    }

    return {
      currentTurnIndex: 0,
      currentTurnUid: live.seats[0]?.uid || live.hostUid,
      turnNumber: Math.max(1, Number(live.turnNumber || 1)) + 1,
      roundNumber: nextIdx + 1,
      phase: 'playing',
      turnStartedAt: nowMs,
      lastActionText: `Time's up! Question ${nextIdx + 1}`,
      boardState: { ...liveBs, answersByQ, index: nextIdx, questionStartedAt: nowMs },
    };
  });
}
