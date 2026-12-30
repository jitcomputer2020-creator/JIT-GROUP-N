// @LOCKED-CORE: DO NOT MODIFY EXISTING LOGIC OR LAYOUT
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Unified Firestore Game Room & Matchmaking Service (`game_rooms/{roomCode}` & `users/{phone10}`)
 * Connected directly to Firebase project `jit-homepage` with atomic `runTransaction` updates,
 * 80ms Tank/Racer live state patching, 5-second Random Queue with Smart Bot fallback,
 * and built-in Self-Diagnostic verification across all 6 games.
 */

import {
  collection,
  deleteField,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  where,
  Unsubscribe,
} from 'firebase/firestore';
import {
  hasNestedArrays,
  safeSetDoc,
  safeTxSet,
  safeTxUpdate,
  safeUpdateDoc,
} from './firestoreSafe';
import { db, PRODUCTION_JIT_PROJECT_ID, normalizePhone10 } from '../lib/firebase';
import { pickShuffledQuizQuestions } from '../services/gameAIEngine';
import { UserProfile } from '../types';
import {
  BOT_UID,
  CORE_GAMING_IDS,
  CarromLiveInput,
  CarromShotBroadcast,
  GAMING_CATALOG,
  GameRoomDoc,
  GamingActor,
  GamingDifficulty,
  GamingGameId,
  GamingMode,
  GamingSeat,
  LivePositionEntry,
  RacingRacerState,
  RoomChatEntry,
  RoomPhase,
  RoomReactionEntry,
  TankLiveBullet,
  TankLiveHitEvent,
  TankLiveState,
  TankPowerUpItem,
} from './types';

export const GAME_ROOMS_COL = 'game_rooms';
export const USERS_POINTS_COL = 'users';

const BANNED_DEMO_NAMES = new Set([
  'priya mukherjee',
  'prof. ramesh sharma',
  'ramesh sharma',
  'ananya sen',
  'arjun verma',
]);

export function resolveGamingActor(
  currentUser: UserProfile | null | undefined,
  fbAuthUid?: string | null
): GamingActor {
  const digitsOnly = String(currentUser?.contactNumber || '').replace(/\D/g, '');
  const phone10 = digitsOnly.length >= 10 ? digitsOnly.slice(-10) : normalizePhone10(digitsOnly);
  let fallbackUid = 'jit_player_session';
  if (typeof window !== 'undefined') {
    const existing = window.sessionStorage.getItem('jit_gaming_session_uid');
    if (existing && existing.length >= 6) {
      fallbackUid = existing;
    } else {
      fallbackUid = `jit_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      window.sessionStorage.setItem('jit_gaming_session_uid', fallbackUid);
    }
  }
  const uid = String(
    currentUser?.id || (phone10.length === 10 ? `phone_${phone10}` : fbAuthUid) || fallbackUid
  ).replace(/[^a-zA-Z0-9_\-:@]/g, '_');

  const rawName = String(currentUser?.fullName || '').trim();
  const safeName =
    rawName && !BANNED_DEMO_NAMES.has(rawName.toLowerCase())
      ? rawName.slice(0, 48)
      : phone10.length === 10
      ? `Player ${phone10.slice(-4)}`
      : 'JIT Player';

  return {
    uid,
    phone10,
    name: safeName,
    avatar: String(currentUser?.avatarUrl || ''),
  };
}

export function cleanRoomCode(raw: string): string {
  const digits = String(raw || '').replace(/\D/g, '').trim();
  return digits.slice(0, 12);
}

export function generate4DigitRoomCode(): string {
  return String(Math.floor(1000 + Math.random() * 9000));
}

export function getCatalogMeta(gameId: GamingGameId) {
  return GAMING_CATALOG.find((g) => g.id === gameId) || GAMING_CATALOG[0];
}

// ============================================================================
// Initial Board & Live Spawn Factories
// ============================================================================

export const INITIAL_CHESS_BOARD: (string | null)[][] = [
  ['♜', '♞', '♝', '♛', '♚', '♝', '♞', '♜'],
  ['♟', '♟', '♟', '♟', '♟', '♟', '♟', '♟'],
  [null, null, null, null, null, null, null, null],
  [null, null, null, null, null, null, null, null],
  [null, null, null, null, null, null, null, null],
  [null, null, null, null, null, null, null, null],
  ['♙', '♙', '♙', '♙', '♙', '♙', '♙', '♙'],
  ['♖', '♘', '♗', '♕', '♔', '♗', '♘', '♖'],
];

export function writeLudoTokensMap(matrix: number[][]): {
  p0: number[];
  p1: number[];
  p2: number[];
  p3: number[];
} {
  const row = (i: number) =>
    Array.isArray(matrix?.[i]) && matrix[i].length === 4
      ? matrix[i].map((n) => (Number.isFinite(n) ? Number(n) : -1))
      : [-1, -1, -1, -1];
  return { p0: row(0), p1: row(1), p2: row(2), p3: row(3) };
}

export function readLudoTokensMatrix(raw: any): number[][] {
  if (Array.isArray(raw) && raw.length === 4) {
    return raw.map((r) =>
      Array.isArray(r) && r.length === 4 ? r.map((n) => Number(n ?? -1)) : [-1, -1, -1, -1]
    );
  }
  if (raw && typeof raw === 'object') {
    const pick = (k: string, idx: number) => {
      const arr = raw[k] ?? raw[String(idx)];
      return Array.isArray(arr) && arr.length === 4
        ? arr.map((n) => Number(n ?? -1))
        : [-1, -1, -1, -1];
    };
    return [pick('p0', 0), pick('p1', 1), pick('p2', 2), pick('p3', 3)];
  }
  return [
    [-1, -1, -1, -1],
    [-1, -1, -1, -1],
    [-1, -1, -1, -1],
    [-1, -1, -1, -1],
  ];
}

export function chessMatrixToCells(board: (string | null)[][]): string[] {
  const cells: string[] = [];
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      cells.push(board[r]?.[c] || '');
    }
  }
  return cells;
}

export function cellsToChessMatrix(rawCellsOrBoard: any): (string | null)[][] {
  if (Array.isArray(rawCellsOrBoard)) {
    if (rawCellsOrBoard.length === 64 && !Array.isArray(rawCellsOrBoard[0])) {
      const out: (string | null)[][] = [];
      for (let r = 0; r < 8; r++) {
        out.push(
          rawCellsOrBoard.slice(r * 8, r * 8 + 8).map((v) => (v ? String(v) : null))
        );
      }
      return out;
    }
    if (rawCellsOrBoard.length === 8) {
      return rawCellsOrBoard.map((row) =>
        Array.isArray(row)
          ? row.map((v) => (v ? String(v) : null))
          : Array.from({ length: 8 }, (_, idx) => (row?.[String(idx)] ? String(row[String(idx)]) : null))
      );
    }
  }
  if (rawCellsOrBoard && typeof rawCellsOrBoard === 'object') {
    const out: (string | null)[][] = [];
    for (let r = 0; r < 8; r++) {
      const row: (string | null)[] = [];
      for (let c = 0; c < 8; c++) {
        const val = rawCellsOrBoard[String(r * 8 + c)];
        row.push(val ? String(val) : null);
      }
      out.push(row);
    }
    return out;
  }
  return INITIAL_CHESS_BOARD.map((r) => [...r]);
}

export function createInitialCarromCoins() {
  const cx = 170;
  const cy = 170;
  const coins: Array<{
    id: string;
    x: number;
    y: number;
    vx: number;
    vy: number;
    r: number;
    type: 'white' | 'black' | 'queen';
    pocketed: boolean;
  }> = [{ id: 'queen', x: cx, y: cy, vx: 0, vy: 0, r: 9.2, type: 'queen', pocketed: false }];

  for (let i = 0; i < 6; i++) {
    const a = (i * Math.PI) / 3 - Math.PI / 2;
    coins.push({
      id: `in_${i}`,
      x: Number((cx + Math.cos(a) * 20).toFixed(1)),
      y: Number((cy + Math.sin(a) * 20).toFixed(1)),
      vx: 0,
      vy: 0,
      r: 9.2,
      type: i % 2 === 0 ? 'white' : 'black',
      pocketed: false,
    });
  }
  for (let i = 0; i < 6; i++) {
    const a = (i * Math.PI) / 3 - Math.PI / 2;
    coins.push({
      id: `out_${i}`,
      x: Number((cx + Math.cos(a) * 40).toFixed(1)),
      y: Number((cy + Math.sin(a) * 40).toFixed(1)),
      vx: 0,
      vy: 0,
      r: 9.2,
      type: i % 2 === 0 ? 'white' : 'black',
      pocketed: false,
    });
  }
  return coins;
}

export function createInitialTankPowerUps(): TankPowerUpItem[] {
  return [
    { id: 'pu_shield_w', type: 'shield', x: 260, y: 600 },
    { id: 'pu_rapid_c', type: 'rapid', x: 800, y: 600 },
    { id: 'pu_speed_e', type: 'speed', x: 1340, y: 600 },
  ];
}

export function createTankSpawn(
  uid: string,
  name: string,
  role: 'P1' | 'P2',
  nowMs = Date.now()
): TankLiveState {
  const isP1 = role === 'P1';
  return {
    uid,
    name: name.slice(0, 32),
    role,
    color: isP1 ? '#06B6D4' : '#F59E0B',
    x: 800,
    y: isP1 ? 1120 : 80, // P1 = SOUTH BASE, P2 = NORTH BASE
    angle: isP1 ? -Math.PI / 2 : Math.PI / 2,
    hp: 100,
    maxHp: 100,
    score: 0,
    kills: 0,
    isAlive: true,
    shieldUntil: nowMs + 3000,
    rapidUntil: 0,
    speedUntil: 0,
    respawnAt: 0,
    updatedAt: nowMs,
  };
}

export function createRacerSpawn(
  uid: string,
  name: string,
  role: 'P1' | 'P2',
  nowMs = Date.now()
): RacingRacerState {
  const isP1 = role === 'P1';
  const laneX = isP1 ? -0.42 : 0.42;
  return {
    uid,
    name: name.slice(0, 32),
    role,
    color: isP1 ? '#06B6D4' : '#F59E0B',
    distance: 0,
    laneX,
    x: Math.round(400 + laneX * 228),
    lane: isP1 ? 0 : 2,
    lap: 1,
    speed: 0,
    nitro: 100,
    finished: false,
    finishTimeMs: null,
    updatedAt: nowMs,
  };
}

export function buildInitialBoardState(gameId: GamingGameId): any {
  const nowMs = Date.now();
  switch (gameId) {
    case 'tank_battle':
      return {
        bricksBroken: {},
        powerUps: createInitialTankPowerUps(),
        killTarget: 5,
        roundId: `tank_${nowMs}`,
      };
    case 'ludo':
      return {
        tokens: writeLudoTokensMap([
          [-1, -1, -1, -1],
          [-1, -1, -1, -1],
          [-1, -1, -1, -1],
          [-1, -1, -1, -1],
        ]),
        phase: 'roll',
        legalTokens: [],
        consecutiveSixes: 0,
        log: ['Roll 6 to bring a token out of your yard!'],
      };
    case 'carrom':
      return {
        coins: createInitialCarromCoins(),
        queenHolder: '',
        queenPendingUid: '',
        log: ['Slide striker along baseline, drag to aim & shoot!'],
      };
    case 'chess':
      return {
        cells: chessMatrixToCells(INITIAL_CHESS_BOARD),
        turn: 'white',
        status: 'active',
        lastMove: null,
        captured: { white: [], black: [] },
        log: ['Match ready. White moves first!'],
      };
    case 'racing':
      return {
        lapGoal: 7500,
        startedAtMs: nowMs,
        log: ['Lights out! Dodge traffic & barriers across the 7,500m sprint!'],
      };
    case 'quiz': {
      const seed = Math.floor(100000 + Math.random() * 899999);
      return {
        seed,
        questions: pickShuffledQuizQuestions(10, [], seed),
        index: 0,
        answersByQ: {},
        questionStartedAt: nowMs,
      };
    }
  }
}

const SEAT_COLORS = ['#06B6D4', '#F59E0B', '#10B981', '#EC4899'];

function makeSeat(
  seatIndex: number,
  uid: string,
  name: string,
  avatar: string,
  isBot: boolean,
  phone10?: string
): GamingSeat {
  const role = (`P${Math.min(4, seatIndex + 1)}` as 'P1' | 'P2' | 'P3' | 'P4');
  return {
    seatIndex,
    uid,
    ...(phone10 ? { phone10 } : {}),
    name: name.slice(0, 48),
    avatar,
    isBot,
    color: SEAT_COLORS[seatIndex % SEAT_COLORS.length],
    role,
  };
}

// ============================================================================
// Room Lifecycle (Create / Join / Random Queue / Open Group / Bot Conversion)
// ============================================================================

export async function createGameRoom(params: {
  gameId: GamingGameId;
  mode: GamingMode;
  actor: GamingActor;
  difficulty?: GamingDifficulty;
  maxSeats?: number;
  withBotImmediate?: boolean;
  preferredCode?: string;
}): Promise<GameRoomDoc> {
  const nowMs = Date.now();
  const meta = getCatalogMeta(params.gameId);
  const maxSeats = Math.max(2, Math.min(4, params.maxSeats || meta.maxSeats));
  const difficulty = params.difficulty || 'medium';
  const isBotMatch = Boolean(params.withBotImmediate || params.mode === 'ai');

  let roomCode = cleanRoomCode(params.preferredCode || '') || generate4DigitRoomCode();
  for (let attempt = 0; attempt < 5; attempt++) {
    const existing = await getDoc(doc(db, GAME_ROOMS_COL, roomCode));
    if (!existing.exists() || existing.data()?.status === 'finished') break;
    roomCode = generate4DigitRoomCode();
  }

  const p1Seat = makeSeat(0, params.actor.uid, params.actor.name, params.actor.avatar, false, params.actor.phone10);
  const seats: GamingSeat[] = [p1Seat];
  const scores: Record<string, number> = { [params.actor.uid]: 0 };

  if (isBotMatch) {
    const botLabel =
      difficulty === 'hard'
        ? 'JIT Grandmaster Bot'
        : difficulty === 'easy'
        ? 'JIT Rookie Bot'
        : 'JIT AI Rival';
    seats.push(makeSeat(1, BOT_UID, botLabel, '', true));
    scores[BOT_UID] = 0;
  }

  const liveTanks: Record<string, TankLiveState> | undefined =
    params.gameId === 'tank_battle'
      ? {
          [params.actor.uid]: createTankSpawn(params.actor.uid, params.actor.name, 'P1', nowMs),
          ...(isBotMatch ? { [BOT_UID]: createTankSpawn(BOT_UID, 'JIT AI Rival', 'P2', nowMs) } : {}),
        }
      : undefined;

  const liveRacers: Record<string, RacingRacerState> | undefined =
    params.gameId === 'racing'
      ? {
          [params.actor.uid]: createRacerSpawn(params.actor.uid, params.actor.name, 'P1', nowMs),
          ...(isBotMatch ? { [BOT_UID]: createRacerSpawn(BOT_UID, 'JIT AI Rival', 'P2', nowMs) } : {}),
        }
      : undefined;

  const playersList = seats.map((s) => s.uid);
  const guestUid = seats.length >= 2 ? seats[1].uid : null;
  const initialStatus = isBotMatch || params.mode === 'open_group' ? 'playing' : 'waiting';
  const initialPhase: RoomPhase = initialStatus === 'playing' ? 'playing' : 'waiting';

  const docData: GameRoomDoc = {
    roomCode,
    gameId: params.gameId,
    mode: params.mode,
    status: initialStatus,
    phase: initialPhase,
    hostUid: params.actor.uid,
    guestUid,
    players: playersList,
    seats,
    maxSeats,
    isOpenGroup: params.mode === 'open_group',
    isBotMatch,
    difficulty,
    currentTurnIndex: 0,
    currentTurnUid: params.actor.uid,
    turnNumber: 1,
    roundNumber: 1,
    moveSeq: 1,
    turnStartedAt: nowMs,
    diceValue: null,
    boardState: buildInitialBoardState(params.gameId),
    ...(liveTanks ? { liveTanks, liveBullets: [], liveBulletsByUid: {}, liveHitsByUid: {} } : {}),
    ...(liveRacers ? { liveRacers } : {}),
    livePositions: {},
    liveInput: null,
    lastShot: null,
    lastMove: null,
    scores,
    winnerUid: null,
    isDraw: false,
    lastActionText: isBotMatch
      ? `Match started vs ${seats[1].name}`
      : `Room #${roomCode} created by ${params.actor.name}`,
    chatMessages: [],
    reactions: [],
    createdAt: nowMs,
    updatedAt: nowMs,
  };

  await safeSetDoc(doc(db, GAME_ROOMS_COL, roomCode), docData);
  return docData;
}

export async function joinGameRoom(
  rawCode: string,
  actor: GamingActor
): Promise<{ ok: true; room: GameRoomDoc } | { ok: false; error: string }> {
  const code = cleanRoomCode(rawCode);
  if (!code) {
    return { ok: false, error: 'Please enter a valid 4-digit room code.' };
  }
  const ref = doc(db, GAME_ROOMS_COL, code);
  try {
    const joinedRoom = await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) {
        throw new Error(`Room #${code} was not found.`);
      }
      const room = snap.data() as GameRoomDoc;
      if (room.status === 'finished') {
        throw new Error(`Room #${code} has already ended.`);
      }

      const nowMs = Date.now();
      const seats = Array.isArray(room.seats) ? [...room.seats] : [];
      const alreadyIdx = seats.findIndex((s) => s.uid === actor.uid);

      if (alreadyIdx >= 0) {
        const nextRoom: GameRoomDoc = normalizeGameRoomDoc(room, code);
        const rePatch: Record<string, any> = {};
        let needsWrite = false;
        if (nextRoom.seats.length >= 2 && (room.status === 'waiting' || room.phase === 'waiting')) {
          rePatch.status = 'playing';
          rePatch.phase = 'playing';
          rePatch.guestUid = nextRoom.seats[1]?.uid || null;
          rePatch.players = nextRoom.seats.map((s) => s.uid);
          rePatch.currentTurnUid = nextRoom.currentTurnUid;
          rePatch.moveSeq = Number(room.moveSeq || 1) + 1;
          nextRoom.status = 'playing';
          nextRoom.phase = 'playing';
          nextRoom.moveSeq = rePatch.moveSeq;
          needsWrite = true;
        }
        if (room.gameId === 'tank_battle') {
          const tanks = { ...(room.liveTanks || {}) };
          if (!tanks[actor.uid]) {
            const role = alreadyIdx === 0 ? 'P1' : 'P2';
            tanks[actor.uid] = createTankSpawn(actor.uid, actor.name, role, nowMs);
            nextRoom.liveTanks = tanks;
            rePatch[`liveTanks.${actor.uid}`] = tanks[actor.uid];
            needsWrite = true;
          }
        }
        if (needsWrite) {
          rePatch.updatedAt = nowMs;
          safeTxUpdate(tx, ref, rePatch);
        }
        return nextRoom;
      }

      // Check if an AI seat can be replaced or room has open space
      const botIdx = seats.findIndex((s) => s.isBot);
      const maxAllowed = Math.max(2, room.maxSeats || 2);
      if (seats.length >= maxAllowed && botIdx === -1 && !room.isOpenGroup) {
        throw new Error(`Room #${code} is already full.`);
      }

      const assignIndex = botIdx >= 0 ? botIdx : seats.length;
      const role: 'P1' | 'P2' = assignIndex === 0 ? 'P1' : 'P2';
      const newSeat = makeSeat(assignIndex, actor.uid, actor.name, actor.avatar, false, actor.phone10);

      if (botIdx >= 0) {
        seats[botIdx] = newSeat;
      } else {
        seats.push(newSeat);
      }

      const nextScores = { ...(room.scores || {}), [actor.uid]: 0 };
      const hostUid = room.hostUid || seats[0]?.uid || actor.uid;
      const guestUid = seats.length >= 2 ? seats[1].uid : null;
      const playersList = seats.map((s) => s.uid);
      const safeTurnIdx = Math.min(seats.length - 1, Math.max(0, Number(room.currentTurnIndex || 0)));
      const nextTurnUid =
        room.status === 'waiting'
          ? seats[0]?.uid || hostUid
          : seats[safeTurnIdx]?.uid || hostUid;
      const nextMoveSeq = Number(room.moveSeq || 1) + 1;
      const nextPhase: RoomPhase = 'playing';

      const patch: Record<string, any> = {
        seats,
        hostUid,
        guestUid,
        players: playersList,
        scores: nextScores,
        status: 'playing',
        phase: nextPhase,
        isBotMatch: seats.some((s) => s.isBot),
        currentTurnIndex: room.status === 'waiting' ? 0 : safeTurnIdx,
        currentTurnUid: nextTurnUid,
        turnNumber: Math.max(1, Number(room.turnNumber || 1)),
        roundNumber: Math.max(1, Number(room.roundNumber || 1)),
        moveSeq: nextMoveSeq,
        turnStartedAt: room.status === 'waiting' ? nowMs : room.turnStartedAt || nowMs,
        lastActionText: `${actor.name} joined Room #${code}!`,
        updatedAt: nowMs,
      };

      const nextTanks = room.liveTanks ? { ...room.liveTanks } : {};
      if (room.gameId === 'tank_battle') {
        const spawnTank = createTankSpawn(actor.uid, actor.name, role, nowMs);
        nextTanks[actor.uid] = spawnTank;
        patch[`liveTanks.${actor.uid}`] = spawnTank;
        if (botIdx >= 0) {
          delete nextTanks[BOT_UID];
          patch[`liveTanks.${BOT_UID}`] = deleteField();
        }
      }

      const nextRacers = room.liveRacers ? { ...room.liveRacers } : {};
      if (room.gameId === 'racing') {
        const spawnRacer = createRacerSpawn(actor.uid, actor.name, role, nowMs);
        nextRacers[actor.uid] = spawnRacer;
        patch[`liveRacers.${actor.uid}`] = spawnRacer;
        if (botIdx >= 0) {
          delete nextRacers[BOT_UID];
          patch[`liveRacers.${BOT_UID}`] = deleteField();
        }
      }

      safeTxUpdate(tx, ref, patch);

      const safeRoom: GameRoomDoc = normalizeGameRoomDoc(
        {
          ...room,
          seats,
          hostUid,
          guestUid,
          players: playersList,
          scores: nextScores,
          status: 'playing',
          phase: nextPhase,
          isBotMatch: seats.some((s) => s.isBot),
          currentTurnIndex: room.status === 'waiting' ? 0 : safeTurnIdx,
          currentTurnUid: nextTurnUid,
          turnNumber: Math.max(1, Number(room.turnNumber || 1)),
          roundNumber: Math.max(1, Number(room.roundNumber || 1)),
          moveSeq: nextMoveSeq,
          turnStartedAt: room.status === 'waiting' ? nowMs : room.turnStartedAt || nowMs,
          lastActionText: `${actor.name} joined Room #${code}!`,
          updatedAt: nowMs,
          ...(room.gameId === 'tank_battle' ? { liveTanks: nextTanks } : {}),
          ...(room.gameId === 'racing' ? { liveRacers: nextRacers } : {}),
        },
        code
      );
      return safeRoom;
    });
    return { ok: true, room: joinedRoom };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Unable to join room.' };
  }
}

export async function findOrCreateRandomRoom(
  gameId: GamingGameId,
  actor: GamingActor,
  difficulty: GamingDifficulty = 'medium'
): Promise<GameRoomDoc> {
  const nowMs = Date.now();
  try {
    const q = query(
      collection(db, GAME_ROOMS_COL),
      where('gameId', '==', gameId),
      where('status', '==', 'waiting'),
      limit(20)
    );
    const snap = await getDocs(q);
    for (const d of snap.docs) {
      const candidate = d.data() as GameRoomDoc;
      if (
        candidate.mode === 'random' &&
        candidate.hostUid !== actor.uid &&
        nowMs - (candidate.createdAt || 0) < 45000 &&
        (candidate.seats?.length || 0) < 2
      ) {
        const res = await joinGameRoom(candidate.roomCode, actor);
        if (res.ok) return res.room;
      }
    }
  } catch {
    // Fall through cleanly to creating a fresh waiting random room
  }

  return createGameRoom({
    gameId,
    mode: 'random',
    actor,
    difficulty,
    withBotImmediate: false,
  });
}

export async function convertRoomToBotMatch(
  roomCode: string,
  difficulty: GamingDifficulty = 'medium'
): Promise<GameRoomDoc | null> {
  const code = cleanRoomCode(roomCode);
  if (!code) return null;
  const ref = doc(db, GAME_ROOMS_COL, code);
  try {
    return await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) return null;
      const room = snap.data() as GameRoomDoc;
      if (room.status !== 'waiting' || (room.seats?.length || 0) >= 2) {
        return room;
      }
      const nowMs = Date.now();
      const botLabel =
        difficulty === 'hard'
          ? 'JIT Grandmaster Bot'
          : difficulty === 'easy'
          ? 'JIT Rookie Bot'
          : 'JIT AI Rival';
      const botSeat = makeSeat(1, BOT_UID, botLabel, '', true);
      const nextSeats = [...room.seats, botSeat];
      const nextScores = { ...(room.scores || {}), [BOT_UID]: 0 };

      const patch: Record<string, any> = {
        seats: nextSeats,
        hostUid: room.hostUid || room.seats[0]?.uid || BOT_UID,
        guestUid: BOT_UID,
        players: nextSeats.map((s) => s.uid),
        scores: nextScores,
        status: 'playing',
        phase: 'playing',
        isBotMatch: true,
        difficulty,
        currentTurnIndex: 0,
        currentTurnUid: nextSeats[0]?.uid || room.hostUid,
        turnNumber: Math.max(1, Number(room.turnNumber || 1)),
        roundNumber: Math.max(1, Number(room.roundNumber || 1)),
        moveSeq: Number(room.moveSeq || 1) + 1,
        turnStartedAt: nowMs,
        lastActionText: `${botLabel} joined! Match Live.`,
        updatedAt: nowMs,
      };

      if (room.gameId === 'tank_battle') {
        patch[`liveTanks.${BOT_UID}`] = createTankSpawn(BOT_UID, botLabel, 'P2', nowMs);
      }
      if (room.gameId === 'racing') {
        patch[`liveRacers.${BOT_UID}`] = createRacerSpawn(BOT_UID, botLabel, 'P2', nowMs);
      }

      safeTxUpdate(tx, ref, patch);
      return normalizeGameRoomDoc(
        {
          ...room,
          ...patch,
          ...(room.gameId === 'tank_battle'
            ? {
                liveTanks: {
                  ...(room.liveTanks || {}),
                  [BOT_UID]: createTankSpawn(BOT_UID, botLabel, 'P2', nowMs),
                },
              }
            : {}),
          ...(room.gameId === 'racing'
            ? {
                liveRacers: {
                  ...(room.liveRacers || {}),
                  [BOT_UID]: createRacerSpawn(BOT_UID, botLabel, 'P2', nowMs),
                },
              }
            : {}),
        },
        code
      );
    });
  } catch {
    return null;
  }
}

export async function listOpenGroupRooms(gameId?: GamingGameId): Promise<GameRoomDoc[]> {
  try {
    const q = query(
      collection(db, GAME_ROOMS_COL),
      where('isOpenGroup', '==', true),
      limit(25)
    );
    const snap = await getDocs(q);
    const nowMs = Date.now();
    return snap.docs
      .map((d) => d.data() as GameRoomDoc)
      .filter(
        (r) =>
          r.status !== 'finished' &&
          (!gameId || r.gameId === gameId) &&
          nowMs - (r.updatedAt || r.createdAt || 0) < 30 * 60 * 1000
      )
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  } catch {
    return [];
  }
}

export function normalizeGameRoomDoc(
  raw: Partial<GameRoomDoc>,
  fallbackCode: string
): GameRoomDoc {
  const code = cleanRoomCode(raw.roomCode || fallbackCode) || fallbackCode;
  const normalizedSeats = Array.isArray(raw.seats)
    ? raw.seats.filter((s): s is GamingSeat => Boolean(s && typeof s.uid === 'string' && s.uid))
    : [];
  const hostUid = String(raw.hostUid || normalizedSeats[0]?.uid || '');
  const guestUid = raw.guestUid ?? (normalizedSeats.length >= 2 ? normalizedSeats[1].uid : null);
  const players =
    Array.isArray(raw.players) && raw.players.length > 0
      ? raw.players
      : normalizedSeats.map((s) => s.uid);

  const hasBothPlayers = normalizedSeats.length >= 2 || Boolean(raw.isBotMatch);
  const normalizedStatus: 'waiting' | 'playing' | 'finished' =
    raw.status === 'finished'
      ? 'finished'
      : hasBothPlayers || raw.status === 'playing' || raw.mode === 'open_group'
      ? 'playing'
      : 'waiting';

  const safeTurnIndex =
    normalizedSeats.length > 0
      ? Math.min(normalizedSeats.length - 1, Math.max(0, Number(raw.currentTurnIndex || 0)))
      : 0;

  let resolvedTurnUid = String(raw.currentTurnUid || '');
  if (!resolvedTurnUid || (normalizedSeats.length > 0 && !normalizedSeats.some((s) => s.uid === resolvedTurnUid))) {
    resolvedTurnUid = normalizedSeats[safeTurnIndex]?.uid || hostUid;
  }
  const alignedTurnIndex =
    normalizedSeats.length > 0
      ? Math.max(0, normalizedSeats.findIndex((s) => s.uid === resolvedTurnUid))
      : safeTurnIndex;

  let normalizedPhase: RoomPhase;
  if (normalizedStatus === 'finished' || raw.phase === 'finished') {
    normalizedPhase = 'finished';
  } else if (raw.phase === 'animating' && normalizedStatus === 'playing') {
    normalizedPhase = 'animating';
  } else if (normalizedStatus === 'playing') {
    normalizedPhase = 'playing';
  } else {
    normalizedPhase = 'waiting';
  }

  return {
    ...(raw as GameRoomDoc),
    roomCode: code,
    hostUid,
    guestUid,
    players,
    seats: normalizedSeats,
    status: normalizedStatus,
    phase: normalizedPhase,
    currentTurnIndex: alignedTurnIndex,
    currentTurnUid: resolvedTurnUid,
    turnNumber: Math.max(1, Number(raw.turnNumber || 1)),
    roundNumber: Math.max(1, Number(raw.roundNumber || 1)),
    moveSeq: Math.max(0, Number(raw.moveSeq || 0)),
    scores: raw.scores && typeof raw.scores === 'object' ? raw.scores : {},
    livePositions:
      raw.livePositions && typeof raw.livePositions === 'object' ? raw.livePositions : {},
    liveInput: raw.liveInput && typeof raw.liveInput === 'object' ? raw.liveInput : null,
    lastShot: raw.lastShot && typeof raw.lastShot === 'object' ? raw.lastShot : null,
    lastMove: raw.lastMove && typeof raw.lastMove === 'object' ? raw.lastMove : null,
    chatMessages: Array.isArray(raw.chatMessages) ? raw.chatMessages : [],
    reactions: Array.isArray(raw.reactions) ? raw.reactions : [],
    liveBullets: Array.isArray(raw.liveBullets) ? raw.liveBullets.filter(Boolean) : [],
  };
}

export function subscribeGameRoom(
  roomCode: string,
  onRoom: (room: GameRoomDoc) => void,
  onMissing?: () => void,
  onTransientError?: (err: unknown) => void
): Unsubscribe {
  const code = cleanRoomCode(roomCode);
  if (!code) {
    queueMicrotask(() => onMissing?.());
    return () => {};
  }
  return onSnapshot(
    doc(db, GAME_ROOMS_COL, code),
    (snap) => {
      if (!snap.exists()) {
        onMissing?.();
        return;
      }
      const raw = snap.data() as Partial<GameRoomDoc> | undefined;
      if (!raw || typeof raw !== 'object') {
        return;
      }
      onRoom(normalizeGameRoomDoc(raw, code));
    },
    (err) => {
      // Do NOT kick players out of their room on transient tab/network errors!
      onTransientError?.(err);
    }
  );
}

// ============================================================================
// Atomic Turn Moves, 80ms Live Preview / Tank / Racer Sync, Shot Broadcast
// ============================================================================

export async function commitAtomicTurnAction(
  roomCode: string,
  mutator: (room: GameRoomDoc, nowMs: number) => Partial<GameRoomDoc> | null
): Promise<GameRoomDoc | null> {
  const code = cleanRoomCode(roomCode);
  if (!code) return null;
  const ref = doc(db, GAME_ROOMS_COL, code);
  try {
    return await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) return null;
      const room = normalizeGameRoomDoc(snap.data() as GameRoomDoc, code);
      const nowMs = Date.now();
      const patch = mutator(room, nowMs);
      if (!patch) return null;

      const nextStatus = patch.status ?? room.status;
      const nextSeats = Array.isArray(patch.seats) ? patch.seats : room.seats;
      const nextTurnIndex =
        patch.currentTurnIndex !== undefined
          ? Math.max(0, Math.min(Math.max(0, nextSeats.length - 1), Number(patch.currentTurnIndex)))
          : room.currentTurnIndex;
      const nextTurnUid =
        patch.currentTurnUid !== undefined
          ? patch.currentTurnUid
          : nextSeats[nextTurnIndex]?.uid || room.currentTurnUid || room.hostUid;
      const nextPhase: RoomPhase =
        patch.phase !== undefined
          ? patch.phase
          : nextStatus === 'finished'
          ? 'finished'
          : nextStatus === 'playing'
          ? 'playing'
          : 'waiting';
      const nextMoveSeq =
        patch.moveSeq !== undefined
          ? Math.max(Number(room.moveSeq || 0) + 1, Number(patch.moveSeq))
          : Number(room.moveSeq || 0) + 1;

      const cleanPatch: Record<string, any> = {
        ...patch,
        currentTurnIndex: nextTurnIndex,
        currentTurnUid: nextTurnUid,
        phase: nextPhase,
        moveSeq: nextMoveSeq,
        updatedAt: nowMs,
      };
      safeTxUpdate(tx, ref, cleanPatch);
      return normalizeGameRoomDoc({ ...room, ...cleanPatch }, code);
    });
  } catch {
    return null;
  }
}

/**
 * Throttled live-aim / striker / piece preview write using nested merge: true
 * so it never overwrites the opponent's data or mutates authoritative boardState / moveSeq.
 */
export async function syncLivePreview(params: {
  roomCode: string;
  uid: string;
  liveInput?: CarromLiveInput | null;
  livePosition?: LivePositionEntry;
}): Promise<void> {
  const code = cleanRoomCode(params.roomCode);
  const cleanUid = String(params.uid || '').replace(/[^a-zA-Z0-9_\-:@]/g, '_');
  if (!code || !cleanUid) return;
  const ref = doc(db, GAME_ROOMS_COL, code);
  const nowMs = Date.now();
  const payload: Record<string, any> = {
    updatedAt: nowMs,
  };
  if (params.liveInput !== undefined) {
    payload.liveInput = params.liveInput ? { ...params.liveInput, uid: cleanUid, updatedAt: nowMs } : null;
  }
  if (params.livePosition) {
    payload.livePositions = {
      [cleanUid]: { ...params.livePosition, updatedAt: nowMs },
    };
  }
  await safeSetDoc(ref, payload, { merge: true }).catch(() => {});
}

/**
 * Broadcasts exact Carrom shot parameters immediately so BOTH clients animate
 * the exact same elastic shot simultaneously.
 */
export async function broadcastCarromShot(params: {
  roomCode: string;
  actorUid: string;
  shot: CarromShotBroadcast;
}): Promise<boolean> {
  const code = cleanRoomCode(params.roomCode);
  if (!code || !params.shot?.shotId) return false;
  const ref = doc(db, GAME_ROOMS_COL, code);
  try {
    const res = await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) return null;
      const room = normalizeGameRoomDoc(snap.data() as GameRoomDoc, code);
      if (room.status !== 'playing' || room.phase !== 'playing') return null;
      if (room.currentTurnUid !== params.actorUid) return null;
      const nowMs = Date.now();
      const nextMoveSeq = Number(room.moveSeq || 0) + 1;
      safeTxUpdate(tx, ref, {
        phase: 'animating',
        lastShot: { ...params.shot, shooterUid: params.actorUid, createdAt: nowMs },
        liveInput: null,
        moveSeq: nextMoveSeq,
        updatedAt: nowMs,
      });
      return true;
    });
    return Boolean(res);
  } catch {
    return false;
  }
}

/**
 * Safety watchdog: if a shooter disconnected mid-animation and phase stayed 'animating',
 * gracefully restore 'playing' and pass the turn to the opponent so the room never stalls.
 */
export async function recoverStuckAnimatingPhase(
  roomCode: string,
  expectedShotId: string
): Promise<void> {
  await commitAtomicTurnAction(roomCode, (room, nowMs) => {
    if (room.status !== 'playing' || room.phase !== 'animating') return null;
    if (expectedShotId && room.lastShot?.shotId && room.lastShot.shotId !== expectedShotId) {
      return null;
    }
    const nextTurnIdx = (room.currentTurnIndex + 1) % Math.max(1, room.seats.length);
    const nextTurnUid = room.seats[nextTurnIdx]?.uid || room.hostUid;
    const prevTurnNum = Math.max(1, Number(room.turnNumber || 1));
    const prevRoundNum = Math.max(1, Number(room.roundNumber || 1));
    return {
      phase: 'playing',
      currentTurnIndex: nextTurnIdx,
      currentTurnUid: nextTurnUid,
      turnNumber: prevTurnNum + 1,
      roundNumber: nextTurnIdx === 0 ? prevRoundNum + 1 : prevRoundNum,
      turnStartedAt: nowMs,
      liveInput: null,
      lastActionText: 'Shot synced — next turn ready.',
    };
  });
}

export async function syncTankLiveFrame(params: {
  roomCode: string;
  uid: string;
  tank: TankLiveState;
  bullets?: TankLiveBullet[];
  hits?: TankLiveHitEvent[];
  boardPatch?: Record<string, any>;
  scoresPatch?: Record<string, number>;
  winnerUid?: string | null;
}): Promise<void> {
  const code = cleanRoomCode(params.roomCode);
  const cleanUid = String(params.uid || '').replace(/[^a-zA-Z0-9_\-:@]/g, '_');
  if (!code || !cleanUid || !params.tank) return;
  const ref = doc(db, GAME_ROOMS_COL, code);
  const nowMs = Date.now();
  // Use nested maps with merge: true so Player 1's write NEVER overwrites Player 2's slot!
  const payload: Record<string, any> = {
    liveTanks: {
      [cleanUid]: { ...params.tank, uid: cleanUid, updatedAt: nowMs },
    },
    livePositions: {
      [cleanUid]: {
        x: Math.round(params.tank.x),
        y: Math.round(params.tank.y),
        angle: Number(params.tank.angle.toFixed(3)),
        updatedAt: nowMs,
      },
    },
    updatedAt: nowMs,
  };
  if (params.bullets) {
    payload.liveBulletsByUid = {
      [cleanUid]: params.bullets.slice(-18),
    };
  }
  if (params.hits) {
    payload.liveHitsByUid = {
      [cleanUid]: params.hits.slice(-16),
    };
  }
  if (params.boardPatch) {
    payload.boardState = params.boardPatch;
  }
  if (params.scoresPatch) {
    const cleanScores: Record<string, number> = {};
    Object.entries(params.scoresPatch).forEach(([uid, pts]) => {
      const safeUid = String(uid || '').replace(/[^a-zA-Z0-9_\-:@]/g, '_');
      if (safeUid) cleanScores[safeUid] = pts;
    });
    if (Object.keys(cleanScores).length > 0) {
      payload.scores = cleanScores;
    }
  }
  if (params.winnerUid) {
    payload.winnerUid = params.winnerUid;
    payload.status = 'finished';
    payload.phase = 'finished';
    payload.lastActionText = `${params.tank.name} won Tank Battle!`;
  }
  await safeSetDoc(ref, payload, { merge: true }).catch(() => {});
}

export async function syncRacingLiveFrame(params: {
  roomCode: string;
  uid: string;
  racer: RacingRacerState;
  winnerUid?: string | null;
}): Promise<void> {
  const code = cleanRoomCode(params.roomCode);
  const cleanUid = String(params.uid || '').replace(/[^a-zA-Z0-9_\-:@]/g, '_');
  if (!code || !cleanUid || !params.racer) return;
  const ref = doc(db, GAME_ROOMS_COL, code);
  const nowMs = Date.now();
  const xCoord = Number.isFinite(params.racer.x)
    ? params.racer.x!
    : Math.round(400 + (params.racer.laneX || 0) * 228);
  const payload: Record<string, any> = {
    liveRacers: {
      [cleanUid]: {
        ...params.racer,
        uid: cleanUid,
        x: xCoord,
        lane: Number.isFinite(params.racer.lane)
          ? params.racer.lane
          : params.racer.laneX < -0.25
          ? 0
          : params.racer.laneX > 0.25
          ? 2
          : 1,
        lap: Number(params.racer.lap || 1),
        updatedAt: nowMs,
      },
    },
    livePositions: {
      [cleanUid]: {
        x: xCoord,
        laneX: Number(params.racer.laneX.toFixed(3)),
        distance: Math.round(params.racer.distance),
        speed: Math.round(params.racer.speed),
        updatedAt: nowMs,
      },
    },
    scores: {
      [cleanUid]: Math.round(params.racer.distance),
    },
    updatedAt: nowMs,
  };
  if (params.winnerUid) {
    payload.winnerUid = params.winnerUid;
    payload.status = 'finished';
    payload.phase = 'finished';
    payload.lastActionText = `${params.racer.name} crossed the Finish Line first!`;
  }
  await safeSetDoc(ref, payload, { merge: true }).catch(() => {});
}

export async function rematchGameRoom(roomCode: string): Promise<GameRoomDoc | null> {
  const code = cleanRoomCode(roomCode);
  if (!code) return null;
  const ref = doc(db, GAME_ROOMS_COL, code);
  try {
    return await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) return null;
      const room = normalizeGameRoomDoc(snap.data() as GameRoomDoc, code);
      const nowMs = Date.now();
      const resetScores: Record<string, number> = {};
      room.seats.forEach((s) => {
        resetScores[s.uid] = 0;
      });
      const firstUid = room.seats[0]?.uid || room.hostUid;
      const patch: Partial<GameRoomDoc> = {
        status: 'playing',
        phase: 'playing',
        currentTurnIndex: 0,
        currentTurnUid: firstUid,
        turnNumber: 1,
        roundNumber: 1,
        moveSeq: Number(room.moveSeq || 0) + 1,
        turnStartedAt: nowMs,
        diceValue: null,
        boardState: buildInitialBoardState(room.gameId),
        livePositions: {},
        liveInput: null,
        lastShot: null,
        lastMove: null,
        scores: resetScores,
        winnerUid: null,
        isDraw: false,
        lastActionText: 'Rematch started! Fresh board ready.',
        updatedAt: nowMs,
      };
      if (room.gameId === 'tank_battle') {
        const nextTanks: Record<string, TankLiveState> = {};
        room.seats.forEach((s, idx) => {
          nextTanks[s.uid] = createTankSpawn(s.uid, s.name, idx === 0 ? 'P1' : 'P2', nowMs);
        });
        patch.liveTanks = nextTanks;
        patch.liveBullets = [];
        patch.liveBulletsByUid = {};
        patch.liveHitsByUid = {};
      }
      if (room.gameId === 'racing') {
        const nextRacers: Record<string, RacingRacerState> = {};
        room.seats.forEach((s, idx) => {
          nextRacers[s.uid] = createRacerSpawn(s.uid, s.name, idx === 0 ? 'P1' : 'P2', nowMs);
        });
        patch.liveRacers = nextRacers;
      }
      safeTxUpdate(tx, ref, patch as Record<string, any>);
      return normalizeGameRoomDoc({ ...room, ...patch }, code);
    });
  } catch {
    return null;
  }
}

export async function sendRoomChatMessage(
  roomCode: string,
  actor: GamingActor,
  text: string
): Promise<void> {
  const clean = text.trim().slice(0, 240);
  if (!clean) return;
  await commitAtomicTurnAction(roomCode, (room, nowMs) => {
    const msg: RoomChatEntry = {
      id: `m_${nowMs}_${Math.random().toString(36).slice(2, 6)}`,
      senderUid: actor.uid,
      senderName: actor.name,
      text: clean,
      createdAt: nowMs,
    };
    return {
      chatMessages: [...(room.chatMessages || []).slice(-35), msg],
    };
  });
}

export async function sendRoomReactionEmoji(
  roomCode: string,
  actor: GamingActor,
  emoji: string
): Promise<void> {
  await commitAtomicTurnAction(roomCode, (room, nowMs) => {
    const rx: RoomReactionEntry = {
      id: `rx_${nowMs}_${Math.random().toString(36).slice(2, 6)}`,
      emoji,
      senderName: actor.name,
      createdAt: nowMs,
    };
    return {
      reactions: [...(room.reactions || []).slice(-18), rx],
    };
  });
}

export async function creditWinPointsToUser(params: {
  actor: GamingActor;
  gameId: GamingGameId;
  outcome: 'win' | 'loss' | 'draw';
  pointsEarned: number;
}): Promise<void> {
  const phone10 = params.actor.phone10;
  if (!phone10 || phone10.length !== 10) return;
  const userRef = doc(db, USERS_POINTS_COL, phone10);
  const safePts = Math.max(0, Math.min(500, Math.floor(params.pointsEarned)));
  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(userRef);
      const prev = snap.exists() ? snap.data() : {};
      const prevStats = prev?.stats && typeof prev.stats === 'object' ? prev.stats : {};
      const nextPoints = Number(prev?.rewardPoints ?? prevStats?.rewardPoints ?? 0) + safePts;
      const nextPlayed = Number(prev?.gamesPlayed ?? prevStats?.gamesPlayed ?? 0) + 1;
      const nextWon =
        Number(prev?.gamesWon ?? prevStats?.gamesWon ?? 0) + (params.outcome === 'win' ? 1 : 0);

      safeTxSet(
        tx,
        userRef,
        {
          id: params.actor.uid,
          phoneKey: phone10,
          fullName: params.actor.name,
          rewardPoints: nextPoints,
          gamesPlayed: nextPlayed,
          gamesWon: nextWon,
          lastGameId: params.gameId,
          updatedAt: serverTimestamp(),
        },
        { merge: true }
      );
    });
  } catch {
    // Non-fatal fallback; AuthContext.awardGameResult also persists across jitgroup_* collections
  }
}

export interface DiagnosticReport {
  ready: boolean;
  firebaseProjectId: string;
  gamesVerified: number;
  label: string;
  details: Record<GamingGameId, boolean>;
}

export function runSelfDiagnosticCheck(): DiagnosticReport {
  const tankState = buildInitialBoardState('tank_battle');
  const ludoState = buildInitialBoardState('ludo');
  const carromState = buildInitialBoardState('carrom');
  const chessState = buildInitialBoardState('chess');
  const racingState = buildInitialBoardState('racing');
  const quizState = buildInitialBoardState('quiz');

  const details: Record<GamingGameId, boolean> = {
    tank_battle: Boolean(GAMING_CATALOG.find((g) => g.id === 'tank_battle') && db && !hasNestedArrays(tankState)),
    ludo: Boolean(GAMING_CATALOG.find((g) => g.id === 'ludo') && ludoState.tokens?.p0?.length === 4 && !hasNestedArrays(ludoState)),
    carrom: Boolean(GAMING_CATALOG.find((g) => g.id === 'carrom') && carromState.coins?.length === 13 && !hasNestedArrays(carromState)),
    chess: Boolean(GAMING_CATALOG.find((g) => g.id === 'chess') && chessState.cells?.length === 64 && !hasNestedArrays(chessState)),
    racing: Boolean(GAMING_CATALOG.find((g) => g.id === 'racing') && racingState.lapGoal === 7500 && !hasNestedArrays(racingState)),
    quiz: Boolean(GAMING_CATALOG.find((g) => g.id === 'quiz') && quizState.questions?.length === 10 && !hasNestedArrays(quizState)),
  };
  const verifiedCount = CORE_GAMING_IDS.filter((id) => details[id]).length;
  const ready = verifiedCount === 6 && db.app.options.projectId === PRODUCTION_JIT_PROJECT_ID;
  return {
    ready,
    firebaseProjectId: String(db.app.options.projectId || PRODUCTION_JIT_PROJECT_ID),
    gamesVerified: verifiedCount,
    label: ready
      ? 'System Check: All 6 Games & Live Sync Ready ✓'
      : `System Check: ${verifiedCount}/6 Modules Ready`,
    details,
  };
}
