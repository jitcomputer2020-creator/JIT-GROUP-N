/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Tank Battle 2D — "Battle to Save & Capture Flag"
 * 1600x1200 Camera-Following Top-Down Tactical Tank Arena
 * Supports AI Solo, 5s Bot-Filled Random Play, Friend 1v1+Bots, and Open Group Multiplayer
 */

import React, { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import {
  AIDifficulty,
  GameMode,
  MultiplayerRoom,
  TankBattleSyncedState,
  TankPowerUpType,
  TankSyncedEntity,
  TankSyncedPowerUp,
  TankSyncedShot,
} from '../../types/multiplayer';
import {
  buildDefaultTankBotsMap,
  isSameUserId,
  normalizeRoomId,
  normalizeTankPlayerKey,
  pushFirestoreTankSlice,
  pushTankMatchPlayerPose,
  subscribeToTankBattleRoom,
  subscribeToTankMatchPlayers,
} from '../../lib/firebase';
import { soundFx } from '../../utils/soundFx';
import { Shield, Zap, Flame, Wrench, RotateCcw, Trophy, Flag, Lock, Unlock, Crosshair } from 'lucide-react';

const ARENA_W = 1600;
const ARENA_H = 1200;
const TILE = 40;
const COLS = ARENA_W / TILE; // 40
const ROWS = ARENA_H / TILE; // 30

const TANK_RADIUS = 17;
const TANK_SPEED = 180; // px/s
const BULLET_SPEED = 420; // px/s
const BOT_BULLET_SPEED = 320; // px/s (slightly slower for fair dodging)
const BOT_BULLET_DAMAGE = 15; // lower bot damage for fair combat
const BOT_DETECT_RADIUS = 330; // medium detection radius
const NORTH_BOT_MAX_Y = 860; // Strictly keep enemy bots in North/Mid zones (never camp South Base)
const LANE_BOUNDS: ReadonlyArray<readonly [number, number]> = [
  [80, 390],
  [410, 770],
  [830, 1190],
  [1210, 1520],
];
const STALE_PLAYER_TIMEOUT_MS = 8000;
const HEARTBEAT_INTERVAL_MS = 2500;
const SYNC_THROTTLE_MS = 50; // 20 updates/sec bi-directional P1 <-> P2 movement/angle sync
const HOST_WORLD_SYNC_MS = 70; // Host authoritative bots object map sync cadence
const BULLET_RADIUS = 5;
const BASE_COOLDOWN_MS = 420;
const RAPID_COOLDOWN_MS = 190;
const FLAG_POS = { x: 800, y: 110, radius: 64 };

type TileType = 'E' | 'S' | 'B' | 'W' | 'P' | 'C';

interface LocalTank extends TankSyncedEntity {
  cooldownUntil: number;
  isLocal: boolean;
  targetX?: number;
  targetY?: number;
  targetAngle?: number;
  patrolCenterX?: number;
  patrolCenterY?: number;
  aiGoalX?: number;
  aiGoalY?: number;
  aiRetargetAt?: number;
}

interface LocalBullet extends TankSyncedShot {
  expiresAtMs: number;
}

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  color: string;
  size: number;
}

interface TankBattleGameProps {
  gameMode: GameMode;
  aiDifficulty: AIDifficulty;
  currentRoom: MultiplayerRoom | null;
  activePlayerId: string;
  activePlayerName: string;
  isWaitingSpectator?: boolean;
  syncedState: TankBattleSyncedState | null;
  onFastSync?: (state: TankBattleSyncedState) => void;
  onSendDataChannel?: (payload: unknown) => void;
  onSubscribeDataChannel?: (listener: (data: any, fromPeerId: string) => void) => () => void;
  onRequestRematch: () => void;
  onMatchFinish: (
    outcome: 'win' | 'loss' | 'draw',
    summary: string,
    points: number
  ) => void;
}

function buildArenaGrid(): TileType[][] {
  const g: TileType[][] = Array.from({ length: ROWS }, () =>
    Array.from({ length: COLS }, () => 'E' as TileType)
  );

  const setRect = (r1: number, c1: number, r2: number, c2: number, t: TileType) => {
    for (let r = Math.max(0, r1); r <= Math.min(ROWS - 1, r2); r++) {
      for (let c = Math.max(0, c1); c <= Math.min(COLS - 1, c2); c++) {
        g[r][c] = t;
      }
    }
  };

  // Horizontal River across center (rows 14-15) with 3 tactical bridges
  setRect(14, 0, 15, COLS - 1, 'W');
  setRect(14, 5, 15, 7, 'P'); // West Bridge
  setRect(14, 18, 15, 21, 'P'); // Center Bridge
  setRect(14, 32, 15, 34, 'P'); // East Bridge

  // North Base Flag Fortification (rows 1-4, cols 16-23) — open front & flanks
  setRect(1, 16, 1, 23, 'S');
  setRect(2, 16, 4, 16, 'B');
  setRect(2, 23, 4, 23, 'B');
  setRect(5, 17, 5, 18, 'B');
  setRect(5, 21, 5, 22, 'B');

  // North Steel Bunkers & Brick Lanes
  setRect(7, 8, 8, 9, 'S');
  setRect(7, 30, 8, 31, 'S');
  setRect(8, 13, 9, 14, 'B');
  setRect(8, 25, 9, 26, 'B');
  setRect(10, 4, 11, 6, 'B');
  setRect(10, 33, 11, 35, 'B');
  setRect(10, 18, 11, 21, 'B');

  // South Steel & Brick Cover (protecting South Base & flanks)
  setRect(18, 12, 19, 13, 'S');
  setRect(18, 26, 19, 27, 'S');
  setRect(19, 5, 20, 7, 'B');
  setRect(19, 32, 20, 34, 'B');
  setRect(20, 18, 21, 21, 'B');
  setRect(23, 10, 24, 11, 'B');
  setRect(23, 28, 24, 29, 'B');
  setRect(25, 17, 25, 22, 'B');
  setRect(26, 7, 27, 7, 'S');
  setRect(26, 32, 27, 32, 'S');

  // Camouflage Bushes (hide tanks inside!)
  setRect(6, 3, 8, 5, 'C');
  setRect(6, 34, 8, 36, 'C');
  setRect(11, 11, 12, 14, 'C');
  setRect(11, 25, 12, 28, 'C');
  setRect(17, 8, 18, 10, 'C');
  setRect(17, 29, 18, 31, 'C');
  setRect(21, 14, 22, 16, 'C');
  setRect(21, 23, 22, 25, 'C');
  setRect(24, 3, 26, 5, 'C');
  setRect(24, 34, 26, 36, 'C');

  return g;
}

const BASE_GRID = buildArenaGrid();

const POWERUP_SPAWN_POINTS: Array<{ x: number; y: number }> = [
  { x: 260, y: 420 },
  { x: 1340, y: 420 },
  { x: 800, y: 460 },
  { x: 480, y: 740 },
  { x: 1120, y: 740 },
  { x: 800, y: 920 },
];

function extractBotsList(
  raw: Record<string, TankSyncedEntity> | TankSyncedEntity[] | undefined | null
): TankSyncedEntity[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.filter((b): b is TankSyncedEntity => Boolean(b && typeof b === 'object' && b.id));
  }
  if (typeof raw === 'object') {
    return Object.values(raw).filter(
      (b): b is TankSyncedEntity => Boolean(b && typeof b === 'object' && b.id)
    );
  }
  return [];
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function lerp(current: number, target: number, alpha: number): number {
  return current + (target - current) * alpha;
}

function extractPoseTs(entity: Partial<TankSyncedEntity> | null | undefined): number {
  if (!entity || typeof entity !== 'object') return 0;
  return Number(entity.ts ?? entity.updatedAtMs ?? entity.updatedAt ?? entity.lastSeen ?? 0);
}

function mergeTankMapsByTimestamp(
  ...maps: Array<Record<string, TankSyncedEntity> | undefined | null>
): Record<string, TankSyncedEntity> {
  const merged: Record<string, TankSyncedEntity> = {};
  maps.forEach((source) => {
    if (!source || typeof source !== 'object') return;
    Object.entries(source).forEach(([rawKey, entry]) => {
      if (!entry || typeof entry !== 'object') return;
      const rawUid = String(entry.uid || entry.id || rawKey || '').trim();
      if (!rawUid || entry.isBot || rawUid.startsWith('bot_') || rawUid.startsWith('ai_')) return;
      const safeKey = normalizeTankPlayerKey(rawUid);
      const prev = merged[safeKey];
      const prevTs = extractPoseTs(prev);
      const incomingTs = extractPoseTs(entry);
      if (prev && prevTs > 0 && (incomingTs <= 0 || incomingTs < prevTs)) {
        return;
      }
      merged[safeKey] = {
        ...entry,
        id: rawUid,
        uid: rawUid,
      };
    });
  });
  return merged;
}

function angleDiff(a: number, b: number): number {
  let d = b - a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

const PLAYER_COLORS = ['#06B6D4', '#10B981', '#F59E0B', '#A855F7'];

export const TankBattleGame: React.FC<TankBattleGameProps> = ({
  gameMode,
  aiDifficulty,
  currentRoom,
  activePlayerId,
  activePlayerName,
  isWaitingSpectator = false,
  syncedState,
  onFastSync,
  onSendDataChannel,
  onSubscribeDataChannel,
  onRequestRematch,
  onMatchFinish,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const joyWrapRef = useRef<HTMLDivElement | null>(null);

  const [directTankState, setDirectTankState] = useState<TankBattleSyncedState | null>(null);
  const [directTankMatchesPlayers, setDirectTankMatchesPlayers] = useState<
    Record<string, TankSyncedEntity>
  >({});
  const [directHostId, setDirectHostId] = useState<string | null>(null);

  const isMultiplayer = Boolean(currentRoom && gameMode !== 'ai');
  const resolvedHostId = directHostId || currentRoom?.hostId || '';
  const isHost = !currentRoom || isSameUserId(resolvedHostId, activePlayerId);
  const mySafeKey = useMemo(() => normalizeTankPlayerKey(activePlayerId), [activePlayerId]);
  const isBotFilledRandom = Boolean(currentRoom?.isBotMatch);

  // Direct Firestore onSnapshot subscription to gameRooms/{roomId} (`tankBattle`)
  // Guarantees immediate bot hydration and live cross-tab/cross-device player updates
  useEffect(() => {
    const code = currentRoom?.roomCode;
    if (!isMultiplayer || !code) {
      setDirectTankState(null);
      setDirectTankMatchesPlayers({});
      setDirectHostId(null);
      return;
    }
    const unsubRoom = subscribeToTankBattleRoom(code, ({ tankBattle, hostId }) => {
      if (hostId) setDirectHostId(hostId);
      if (tankBattle) setDirectTankState(tankBattle);
    });
    const unsubTankMatches = subscribeToTankMatchPlayers(code, (playersMap) => {
      if (playersMap && typeof playersMap === 'object') {
        Object.entries(playersMap).forEach(([k, pt]) => {
          applyRemotePlayerUpdate(pt as Partial<TankSyncedEntity>, k);
        });
      }
      setDirectTankMatchesPlayers(playersMap as Record<string, TankSyncedEntity>);
    });
    return () => {
      unsubRoom();
      unsubTankMatches();
    };
  }, [isMultiplayer, currentRoom?.roomCode]);

  // Merge authoritative Firestore room.tankBattle / tankMatches / boardState with fast WS & WebRTC deltas (newest ts wins)
  const effectiveSyncedState = useMemo<TankBattleSyncedState | null>(() => {
    const roomTankMatch: TankBattleSyncedState | null =
      directTankState ||
      currentRoom?.tankBattle ||
      currentRoom?.tankMatch ||
      (currentRoom?.boardState && typeof currentRoom.boardState === 'object'
        ? (currentRoom.boardState as TankBattleSyncedState)
        : null);
    if (
      !roomTankMatch &&
      !syncedState &&
      Object.keys(directTankMatchesPlayers).length === 0
    ) {
      return null;
    }

    const directBotsList = extractBotsList(directTankState?.bots);
    const roomBotsList = extractBotsList((currentRoom?.tankBattle || currentRoom?.tankMatch)?.bots);
    const wsBotsList = extractBotsList(syncedState?.bots);
    const mergedBots =
      directBotsList.length > 0
        ? directBotsList
        : wsBotsList.length > 0
        ? wsBotsList
        : roomBotsList;

    const mergedPlayers = mergeTankMapsByTimestamp(
      currentRoom?.tankBattle?.tanks,
      currentRoom?.tankBattle?.players,
      currentRoom?.tankMatch?.tanks,
      currentRoom?.tankMatch?.players,
      directTankState?.tanks,
      directTankState?.players,
      syncedState?.tanks,
      syncedState?.players,
      directTankMatchesPlayers
    );

    return {
      ...(roomTankMatch || {}),
      ...(syncedState || {}),
      players: mergedPlayers,
      tanks: mergedPlayers,
      shots: {
        ...(roomTankMatch?.shots || {}),
        ...(syncedState?.shots || {}),
      },
      bullets: {
        ...(roomTankMatch?.bullets || {}),
        ...(syncedState?.bullets || {}),
      },
      bricks: {
        ...(roomTankMatch?.bricks || {}),
        ...(roomTankMatch?.broken || {}),
        ...(roomTankMatch?.destroyedBricks || {}),
        ...(syncedState?.bricks || {}),
        ...(syncedState?.broken || {}),
        ...(syncedState?.destroyedBricks || {}),
      },
      broken: {
        ...(roomTankMatch?.broken || {}),
        ...(roomTankMatch?.bricks || {}),
        ...(roomTankMatch?.destroyedBricks || {}),
        ...(syncedState?.broken || {}),
        ...(syncedState?.bricks || {}),
        ...(syncedState?.destroyedBricks || {}),
      },
      destroyedBricks: {
        ...(roomTankMatch?.destroyedBricks || {}),
        ...(roomTankMatch?.bricks || {}),
        ...(roomTankMatch?.broken || {}),
        ...(syncedState?.destroyedBricks || {}),
        ...(syncedState?.bricks || {}),
        ...(syncedState?.broken || {}),
      },
      claimedPowerUps: {
        ...(roomTankMatch?.claimedPowerUps || {}),
        ...(syncedState?.claimedPowerUps || {}),
      },
      botHits: {
        ...(roomTankMatch?.botHits || {}),
        ...(syncedState?.botHits || {}),
      },
      bots: mergedBots,
      botsInitialized: Boolean(
        directTankState?.botsInitialized ||
          roomTankMatch?.botsInitialized ||
          syncedState?.botsInitialized ||
          mergedBots.length > 0
      ),
      botShots: syncedState?.botShots ?? roomTankMatch?.botShots,
      powerUps: syncedState?.powerUps ?? roomTankMatch?.powerUps,
      countdownStartedAt:
        roomTankMatch?.countdownStartedAt ?? syncedState?.countdownStartedAt ?? null,
      matchStartedAt:
        roomTankMatch?.matchStartedAt ?? syncedState?.matchStartedAt ?? null,
      roundStartId:
        roomTankMatch?.roundStartId || syncedState?.roundStartId || syncedState?._startId,
      flagUnlocked: Boolean(roomTankMatch?.flagUnlocked || syncedState?.flagUnlocked),
      matchRewardClaimed: Boolean(
        roomTankMatch?.matchRewardClaimed || syncedState?.matchRewardClaimed
      ),
      matchRewardClaimedBy: {
        ...(roomTankMatch?.matchRewardClaimedBy || {}),
        ...(syncedState?.matchRewardClaimedBy || {}),
      },
      finished: Boolean(roomTankMatch?.finished || syncedState?.finished),
      winnerId: roomTankMatch?.winnerId ?? syncedState?.winnerId ?? null,
      winnerName: roomTankMatch?.winnerName ?? syncedState?.winnerName ?? null,
    };
  }, [
    directTankState,
    currentRoom?.tankBattle,
    currentRoom?.tankMatch,
    currentRoom?.boardState,
    syncedState,
  ]);

  // HUD React state (updated at ~10Hz or on discrete events to keep 60fps loop zero-GC)
  const [hudState, setHudState] = useState({
    hp: 100,
    maxHp: 100,
    alive: true,
    enemiesLeft: 2,
    kills: 0,
    flagUnlocked: false,
    spawnShieldSec: 3,
    shieldSec: 0,
    rapidSec: 0,
    speedSec: 0,
    inBush: false,
    syncingBots: false,
    countdownLabel: '3' as string | null,
    winnerId: null as string | null,
    winnerName: null as string | null,
    finished: false,
    didWin: false,
  });

  // Virtual Joystick visual knob state
  const [joyKnob, setJoyKnob] = useState({ x: 0, y: 0, active: false });

  // Refs for 60fps simulation engine
  const keysRef = useRef<Set<string>>(new Set());
  const joyVecRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const fireHeldRef = useRef(false);
  const joyPointerIdRef = useRef<number | null>(null);
  const firePointerIdRef = useRef<number | null>(null);

  const brokenRef = useRef<Record<string, boolean>>({});
  const newlyBrokenQueueRef = useRef<string[]>([]);
  const newBulletsQueueRef = useRef<TankSyncedShot[]>([]);
  const expiredBulletsQueueRef = useRef<string[]>([]);
  const botDamageQueueRef = useRef<Record<string, number>>({});
  const stalePlayerKeysQueueRef = useRef<string[]>([]);
  const seenShotIdsRef = useRef<Set<string>>(new Set());
  const seenBotHitIdsRef = useRef<Set<string>>(new Set());
  const claimedPowerUpsRef = useRef<Record<string, string>>({});
  const remotePlayerHeartbeatRef = useRef<
    Map<string, { remoteStamp: number; localObservedAt: number }>
  >(new Map());
  const remotePlayerLastTsRef = useRef<Map<string, number>>(new Map());
  const tankMatchesWriteInFlightRef = useRef<boolean>(false);
  const pendingTimersRef = useRef<Set<number>>(new Set());

  const localTankRef = useRef<LocalTank | null>(null);
  const remoteTanksRef = useRef<Map<string, LocalTank>>(new Map());
  const botsRef = useRef<Map<string, LocalTank>>(new Map());
  const hostBotsSyncedRef = useRef<boolean>(false);
  const bulletsRef = useRef<LocalBullet[]>([]);
  const powerUpsRef = useRef<TankSyncedPowerUp[]>([]);
  const particlesRef = useRef<Particle[]>([]);
  const cameraRef = useRef<{ x: number; y: number }>({ x: 400, y: 650 });
  const flagUnlockedRef = useRef(false);
  const matchEndRef = useRef<{ finished: boolean; winnerId: string | null; winnerName: string | null }>({
    finished: false,
    winnerId: null,
    winnerName: null,
  });
  const awardedRef = useRef(false);
  const matchRewardClaimedRef = useRef(false);
  const lastSyncAtRef = useRef(0);
  const lastWorldSyncAtRef = useRef(0);
  const lastSyncedPoseRef = useRef<{ x: number; y: number; angle: number; hp: number }>({
    x: 0,
    y: 0,
    angle: 0,
    hp: 100,
  });
  const lastPowerUpSpawnAtRef = useRef(0);
  const countdownEndRef = useRef<number>(Date.now() + 3000);
  const matchActiveAtRef = useRef<number>(Date.now() + 3000);
  const roundStartIdRef = useRef<string>('');
  const lastSyncedStartIdRef = useRef<string>('');

  const propsRef = useRef({
    gameMode,
    aiDifficulty,
    currentRoom,
    activePlayerId,
    activePlayerName,
    isWaitingSpectator,
    isMultiplayer,
    isHost,
    isBotFilledRandom,
    mySafeKey,
    onFastSync,
    onSendDataChannel,
    onMatchFinish,
  });
  propsRef.current = {
    gameMode,
    aiDifficulty,
    currentRoom,
    activePlayerId,
    activePlayerName,
    isWaitingSpectator,
    isMultiplayer,
    isHost,
    isBotFilledRandom,
    mySafeKey,
    onFastSync,
    onSendDataChannel,
    onMatchFinish,
  };

  const spawnExplosion = useCallback((x: number, y: number, color: string, count = 14) => {
    for (let i = 0; i < count; i++) {
      const ang = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.4;
      const spd = 45 + Math.random() * 140;
      particlesRef.current.push({
        x,
        y,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd,
        life: 0,
        maxLife: 0.25 + Math.random() * 0.3,
        color,
        size: 3 + Math.random() * 4,
      });
    }
  }, []);

  const isSolidTileForTank = useCallback((r: number, c: number): boolean => {
    if (r < 0 || r >= ROWS || c < 0 || c >= COLS) return true;
    const t = BASE_GRID[r][c];
    if (t === 'S' || t === 'W') return true;
    if (t === 'B' && !brokenRef.current[`${r}_${c}`]) return true;
    return false;
  }, []);

  const isTileBush = useCallback((x: number, y: number): boolean => {
    const c = Math.floor(x / TILE);
    const r = Math.floor(y / TILE);
    if (r < 0 || r >= ROWS || c < 0 || c >= COLS) return false;
    return BASE_GRID[r][c] === 'C';
  }, []);

  const tankCollidesMap = useCallback(
    (x: number, y: number, radius = TANK_RADIUS): boolean => {
      if (x - radius < 4 || x + radius > ARENA_W - 4 || y - radius < 4 || y + radius > ARENA_H - 4) {
        return true;
      }
      const cMin = Math.floor((x - radius) / TILE);
      const cMax = Math.floor((x + radius) / TILE);
      const rMin = Math.floor((y - radius) / TILE);
      const rMax = Math.floor((y + radius) / TILE);
      for (let r = rMin; r <= rMax; r++) {
        for (let c = cMin; c <= cMax; c++) {
          if (isSolidTileForTank(r, c)) {
            return true;
          }
        }
      }
      return false;
    },
    [isSolidTileForTank]
  );

  // Helper to push our tank/world snapshot to Firestore + Fast WS (50-80ms throttle)
  const pushSyncNow = useCallback(
    (
      forceImmediate = false,
      extra?: {
        claimedPuId?: string;
        winner?: { id: string; name: string };
        claimReward?: boolean;
      }
    ) => {
      const { currentRoom: room, isMultiplayer: mp, isHost: hostRole, activePlayerId: pid } =
        propsRef.current;
      if (!mp || !room || !localTankRef.current) return;

      const now = Date.now();
      if (!forceImmediate && now - lastSyncAtRef.current < SYNC_THROTTLE_MS) return;
      lastSyncAtRef.current = now;

      const myT = localTankRef.current;
      lastSyncedPoseRef.current = {
        x: Math.round(myT.x),
        y: Math.round(myT.y),
        angle: Number(myT.angle.toFixed(2)),
        hp: myT.hp,
      };
      const myTankPayload: TankSyncedEntity = {
        id: myT.id,
        uid: myT.id,
        name: myT.name,
        color: myT.color || '#06B6D4',
        isBot: false,
        team: myT.team,
        x: Math.round(myT.x),
        y: Math.round(myT.y),
        vx: Math.round(myT.vx || 0),
        vy: Math.round(myT.vy || 0),
        angle: Number(myT.angle.toFixed(2)),
        turretAngle: Number((myT.turretAngle ?? myT.angle).toFixed(2)),
        hp: myT.hp,
        maxHp: myT.maxHp,
        alive: myT.alive,
        isAlive: myT.alive,
        kills: myT.kills,
        spawnProtectionUntil: myT.spawnProtectionUntil || 0,
        shieldUntil: myT.shieldUntil || 0,
        rapidUntil: myT.rapidUntil || 0,
        speedUntil: myT.speedUntil || 0,
        lastSeen: now,
        updatedAt: now,
        updatedAtMs: now,
        ts: now,
      };

      const myActiveShots = bulletsRef.current
        .filter((b) => isSameUserId(b.ownerId, pid) && b.expiresAtMs > now)
        .slice(-6)
        .map(({ id, ownerId, team, x, y, vx, vy, damage, createdAtMs }) => ({
          id,
          ownerId,
          ownerUid: pid,
          team,
          x: Math.round(x),
          y: Math.round(y),
          vx: Math.round(vx),
          vy: Math.round(vy),
          ...(typeof damage === 'number' ? { damage } : {}),
          createdAtMs,
        }));

      const newlyFiredBullets = newBulletsQueueRef.current.splice(0, 6);
      const expiredBullets = expiredBulletsQueueRef.current.splice(0, 10);
      const newlyBroken = newlyBrokenQueueRef.current.splice(0, 20);
      const pendingBotHits = { ...botDamageQueueRef.current };
      botDamageQueueRef.current = {};
      const stalePlayers = hostRole ? stalePlayerKeysQueueRef.current.splice(0, 10) : [];

      let hostWorld:
        | {
            bots?: Record<string, TankSyncedEntity>;
            botsInitialized?: boolean;
            botShots?: TankSyncedShot[];
            powerUps?: TankSyncedPowerUp[];
            flagUnlocked?: boolean;
            countdownStartedAt?: number | null;
            matchStartedAt?: number | null;
          }
        | undefined;

      if (hostRole && (forceImmediate || now - lastWorldSyncAtRef.current >= HOST_WORLD_SYNC_MS)) {
        lastWorldSyncAtRef.current = now;
        const botsObjectMap: Record<string, TankSyncedEntity> = {};
        botsRef.current.forEach((b) => {
          botsObjectMap[b.id] = {
            id: b.id,
            name: b.name,
            isBot: true,
            team: b.team,
            ...(typeof b.laneIndex === 'number' ? { laneIndex: b.laneIndex } : {}),
            x: Math.round(b.x),
            y: Math.round(b.y),
            vx: Math.round(b.vx || 0),
            vy: Math.round(b.vy || 0),
            angle: Number(b.angle.toFixed(2)),
            turretAngle: Number((b.turretAngle ?? b.angle).toFixed(2)),
            hp: b.hp,
            maxHp: b.maxHp,
            alive: b.alive,
            isAlive: b.alive,
            kills: b.kills,
            updatedAt: now,
            updatedAtMs: now,
          };
        });
        const botShotsArr = bulletsRef.current
          .filter((b) => (b.ownerId.startsWith('bot_') || b.ownerId.startsWith('ai_')) && b.expiresAtMs > now)
          .slice(-8)
          .map(({ id, ownerId, team, x, y, vx, vy, damage, createdAtMs }) => ({
            id,
            ownerId,
            team,
            x: Math.round(x),
            y: Math.round(y),
            vx: Math.round(vx),
            vy: Math.round(vy),
            ...(typeof damage === 'number' ? { damage } : {}),
            createdAtMs,
          }));

        const unClaimedPowerUps = powerUpsRef.current.filter(
          (p) => !claimedPowerUpsRef.current[p.id]
        );

        hostWorld = {
          bots: botsObjectMap,
          botsInitialized: true,
          botShots: botShotsArr,
          powerUps: unClaimedPowerUps,
          flagUnlocked: flagUnlockedRef.current,
        };
      }

      if (propsRef.current.onSendDataChannel) {
        propsRef.current.onSendDataChannel({
          type: 'TANK_POSE',
          roomId: room.roomCode,
          player: myTankPayload,
        });
        newlyFiredBullets.forEach((nb) => {
          propsRef.current.onSendDataChannel?.({
            type: 'TANK_SHOT',
            roomId: room.roomCode,
            shot: nb,
          });
        });
      }

      if (propsRef.current.onFastSync) {
        const bulletsMapPatch: Record<string, TankSyncedShot> = {};
        newlyFiredBullets.forEach((nb) => {
          bulletsMapPatch[nb.id] = nb;
        });
        propsRef.current.onFastSync({
          players: { [propsRef.current.mySafeKey]: myTankPayload },
          tanks: { [propsRef.current.mySafeKey]: myTankPayload },
          shots: { [propsRef.current.mySafeKey]: myActiveShots },
          ...(Object.keys(bulletsMapPatch).length > 0 ? { bullets: bulletsMapPatch } : {}),
          ...(hostWorld || {}),
          ...(extra?.claimReward
            ? {
                matchRewardClaimed: true,
                matchRewardClaimedBy: { [propsRef.current.mySafeKey]: true },
              }
            : {}),
          ...(extra?.winner
            ? {
                finished: true,
                winnerId: extra.winner.id,
                winnerName: extra.winner.name,
              }
            : {}),
          byPlayerId: pid,
          updatedAt: now,
          timestamp: now,
          ts: now,
        });
      }

      if (!tankMatchesWriteInFlightRef.current) {
        tankMatchesWriteInFlightRef.current = true;
        void pushTankMatchPlayerPose(String(room.roomCode), {
          ...myTankPayload,
          uid: myT.id,
          isAlive: myT.alive,
          ts: now,
        }).finally(() => {
          tankMatchesWriteInFlightRef.current = false;
        });
      }

      void pushFirestoreTankSlice(room.roomCode, {
        actorId: pid,
        myTank: myTankPayload,
        myShots: myActiveShots,
        newBullets: newlyFiredBullets.length > 0 ? newlyFiredBullets : undefined,
        expiredBulletIds: expiredBullets.length > 0 ? expiredBullets : undefined,
        newlyBrokenTiles: newlyBroken,
        claimedPowerUpId: extra?.claimedPuId,
        botHits: Object.keys(pendingBotHits).length > 0 ? pendingBotHits : undefined,
        stalePlayerKeys: stalePlayers.length > 0 ? stalePlayers : undefined,
        matchRewardClaimed: extra?.claimReward,
        hostWorld,
        ...(extra?.winner
          ? {
              winnerId: extra.winner.id,
              winnerName: extra.winner.name,
              finished: true,
            }
          : {}),
      });
    },
    []
  );

  // Strict monotonic remote player merge helper (never overwrites live ts > 0 coordinates with defaults or stale packets)
  const applyRemotePlayerUpdate = useCallback(
    (tData: Partial<TankSyncedEntity> | null | undefined, fallbackKey?: string) => {
      if (!tData || typeof tData !== 'object') return;
      const { activePlayerId: pid, mySafeKey: selfKey } = propsRef.current;
      const remoteUid = String(tData.uid || tData.id || fallbackKey || '').trim();
      if (!remoteUid || tData.isBot || remoteUid.startsWith('bot_') || remoteUid.startsWith('ai_')) {
        return;
      }
      const normalizedKey = normalizeTankPlayerKey(remoteUid);
      if (
        normalizedKey === selfKey ||
        fallbackKey === selfKey ||
        isSameUserId(remoteUid, pid)
      ) {
        return;
      }

      const incomingTs = extractPoseTs(tData);
      const prevTs = remotePlayerLastTsRef.current.get(normalizedKey) ?? 0;
      if (prevTs > 0 && incomingTs <= 0) return;
      if (prevTs > 0 && incomingTs < prevTs) return;
      if (incomingTs > 0) {
        remotePlayerLastTsRef.current.set(normalizedKey, incomingTs);
      }

      const nowObserve = Date.now();
      const existing = remoteTanksRef.current.get(normalizedKey);
      const prevHb = remotePlayerHeartbeatRef.current.get(normalizedKey);
      if (!prevHb) {
        remotePlayerHeartbeatRef.current.set(normalizedKey, {
          remoteStamp: incomingTs,
          localObservedAt: nowObserve,
        });
      } else {
        const nextX = typeof tData.x === 'number' ? tData.x : existing?.x ?? 800;
        const nextY = typeof tData.y === 'number' ? tData.y : existing?.y ?? 1090;
        const poseChanged =
          !existing ||
          Math.abs((existing.targetX ?? existing.x) - nextX) > 0.5 ||
          Math.abs((existing.targetY ?? existing.y) - nextY) > 0.5 ||
          existing.hp !== tData.hp;
        if (incomingTs !== prevHb.remoteStamp || poseChanged) {
          remotePlayerHeartbeatRef.current.set(normalizedKey, {
            remoteStamp: incomingTs,
            localObservedAt: nowObserve,
          });
        }
      }

      const isRemoteAlive =
        typeof tData.isAlive === 'boolean'
          ? tData.isAlive
          : typeof tData.alive === 'boolean'
          ? tData.alive
          : Number(tData.hp ?? existing?.hp ?? 100) > 0;

      const nextX = typeof tData.x === 'number' ? tData.x : existing?.x ?? 800;
      const nextY = typeof tData.y === 'number' ? tData.y : existing?.y ?? 1090;
      const nextAngle =
        typeof tData.angle === 'number' ? tData.angle : existing?.angle ?? -Math.PI / 2;
      const nextTurretAngle =
        typeof tData.turretAngle === 'number'
          ? tData.turretAngle
          : existing?.turretAngle ?? nextAngle;

      // Snap immediately on first real live packet (prevTs === 0 && incomingTs > 0) so spawn placeholders never drift slowly
      const shouldSnap = !existing || (prevTs === 0 && incomingTs > 0);

      remoteTanksRef.current.set(normalizedKey, {
        ...(existing || {}),
        ...tData,
        id: remoteUid,
        uid: remoteUid,
        name: tData.name || existing?.name || 'Commander',
        isBot: false,
        team: tData.team || existing?.team || 'south',
        hp: typeof tData.hp === 'number' ? tData.hp : existing?.hp ?? 100,
        maxHp: typeof tData.maxHp === 'number' ? tData.maxHp : existing?.maxHp ?? 100,
        kills: typeof tData.kills === 'number' ? tData.kills : existing?.kills ?? 0,
        alive: isRemoteAlive,
        isAlive: isRemoteAlive,
        vx: tData.vx ?? existing?.vx ?? 0,
        vy: tData.vy ?? existing?.vy ?? 0,
        cooldownUntil: 0,
        isLocal: false,
        x: shouldSnap ? nextX : existing.x,
        y: shouldSnap ? nextY : existing.y,
        angle: shouldSnap ? nextAngle : existing.angle,
        turretAngle: shouldSnap ? nextTurretAngle : existing.turretAngle ?? existing.angle,
        targetX: nextX,
        targetY: nextY,
        targetAngle: nextTurretAngle,
        updatedAt: incomingTs || existing?.updatedAt || nowObserve,
        updatedAtMs: incomingTs || existing?.updatedAtMs || nowObserve,
        ts: incomingTs || existing?.ts || 0,
      });
    },
    []
  );

  // Initialize / reset fresh match state
  const initLocalMatch = useCallback(() => {
    const {
      currentRoom: room,
      activePlayerId: pid,
      activePlayerName: pname,
      isMultiplayer: mp,
      isHost: hostRole,
      isBotFilledRandom: botRandom,
      aiDifficulty: diff,
      isWaitingSpectator: spectator,
    } = propsRef.current;

    pendingTimersRef.current.forEach((tId) => window.clearTimeout(tId));
    pendingTimersRef.current.clear();

    brokenRef.current = {};
    newlyBrokenQueueRef.current = [];
    newBulletsQueueRef.current = [];
    expiredBulletsQueueRef.current = [];
    botDamageQueueRef.current = {};
    stalePlayerKeysQueueRef.current = [];
    seenShotIdsRef.current.clear();
    seenBotHitIdsRef.current.clear();
    claimedPowerUpsRef.current = {};
    remotePlayerHeartbeatRef.current.clear();
    remotePlayerLastTsRef.current.clear();
    bulletsRef.current = [];
    particlesRef.current = [];
    remoteTanksRef.current.clear();
    botsRef.current.clear();
    flagUnlockedRef.current = false;
    awardedRef.current = false;
    matchRewardClaimedRef.current = false;
    matchEndRef.current = { finished: false, winnerId: null, winnerName: null };

    const nowMs = Date.now();
    const roomInitialTankState = room?.tankBattle || room?.tankMatch;
    const syncedCountdownBase =
      typeof roomInitialTankState?.countdownStartedAt === 'number' &&
      Math.abs(nowMs - roomInitialTankState.countdownStartedAt) < 15000
        ? roomInitialTankState.countdownStartedAt
        : nowMs;
    // Synchronized 3..2..1..FIGHT countdown on fresh start/rematch
    countdownEndRef.current = syncedCountdownBase + 3000;
    matchActiveAtRef.current = syncedCountdownBase + 3000;
    lastPowerUpSpawnAtRef.current = syncedCountdownBase + 3000;
    lastSyncAtRef.current = 0;
    lastWorldSyncAtRef.current = 0;

    // Guaranteed open, side-by-side South Base spawns (P1 & P2 both visible inside 800x520 viewport!)
    let spawnX = 800;
    let spawnY = 1090;
    let seatIdx = 0;
    if (mp && room) {
      const foundIdx = room.players.findIndex((p) => isSameUserId(p.id, pid));
      seatIdx = foundIdx >= 0 ? foundIdx : isSameUserId(room.hostId, pid) ? 0 : 1;
      const southSpawns = [
        { x: 720, y: 1090 },
        { x: 880, y: 1090 },
        { x: 600, y: 1090 },
        { x: 1000, y: 1090 },
      ];
      const sp = southSpawns[seatIdx % southSpawns.length];
      spawnX = sp.x;
      spawnY = sp.y;
    }

    // Double-check open tile safety fallback
    if (tankCollidesMap(spawnX, spawnY)) {
      spawnX = 800;
      spawnY = 1090;
    }

    const myColor = PLAYER_COLORS[seatIdx % PLAYER_COLORS.length];
    const spawnShieldUntil = matchActiveAtRef.current + 3000;

    localTankRef.current = {
      id: pid,
      uid: pid,
      name: pname || 'Commander',
      color: myColor,
      isBot: false,
      team: 'south',
      x: spawnX,
      y: spawnY,
      vx: 0,
      vy: 0,
      angle: -Math.PI / 2,
      turretAngle: -Math.PI / 2,
      hp: 100,
      maxHp: 100,
      alive: !spectator,
      isAlive: !spectator,
      kills: 0,
      spawnProtectionUntil: spawnShieldUntil,
      cooldownUntil: 0,
      isLocal: true,
      lastSeen: nowMs,
      updatedAt: nowMs,
      updatedAtMs: nowMs,
    };

    // Hydrate any already-present room players (so P1 & P2 see each other from frame 1!)
    if (mp && roomInitialTankState?.players && typeof roomInitialTankState.players === 'object') {
      Object.entries(roomInitialTankState.players).forEach(([k, pt]) => {
        if (!pt || isSameUserId(pt.id || pt.uid || '', pid)) return;
        const nKey = normalizeTankPlayerKey(pt.id || pt.uid || k);
        const rStamp = extractPoseTs(pt);
        if (rStamp > 0) {
          remotePlayerLastTsRef.current.set(nKey, rStamp);
        }
        remotePlayerHeartbeatRef.current.set(nKey, {
          remoteStamp: rStamp,
          localObservedAt: nowMs,
        });
        remoteTanksRef.current.set(nKey, {
          ...pt,
          id: pt.id || pt.uid || nKey,
          uid: pt.uid || pt.id || nKey,
          alive: pt.isAlive ?? pt.alive ?? true,
          isAlive: pt.isAlive ?? pt.alive ?? true,
          cooldownUntil: 0,
          isLocal: false,
          targetX: pt.x,
          targetY: pt.y,
          targetAngle: pt.turretAngle ?? pt.angle,
          ts: rStamp,
        });
      });
    } else if (mp && room && Array.isArray(room.players)) {
      const southSpawns = [
        { x: 720, y: 1090 },
        { x: 880, y: 1090 },
        { x: 600, y: 1090 },
        { x: 1000, y: 1090 },
      ];
      room.players.forEach((rp, idx) => {
        if (!rp?.id || isSameUserId(rp.id, pid)) return;
        const nKey = normalizeTankPlayerKey(rp.id);
        const rsp = southSpawns[idx % southSpawns.length];
        remoteTanksRef.current.set(nKey, {
          id: rp.id,
          uid: rp.id,
          name: rp.name || `Player ${idx + 1}`,
          color: PLAYER_COLORS[idx % PLAYER_COLORS.length],
          isBot: false,
          team: 'south',
          x: rsp.x,
          y: rsp.y,
          vx: 0,
          vy: 0,
          angle: -Math.PI / 2,
          turretAngle: -Math.PI / 2,
          hp: 100,
          maxHp: 100,
          alive: true,
          isAlive: true,
          kills: 0,
          cooldownUntil: 0,
          isLocal: false,
          targetX: rsp.x,
          targetY: rsp.y,
          targetAngle: -Math.PI / 2,
          updatedAt: 0,
          updatedAtMs: 0,
          ts: 0,
        });
      });
    }

    // Hydrate Bots immediately from room snapshot OR initialize bot_1..bot_4 object map cleanly
    const existingRoomBots = extractBotsList(roomInitialTankState?.bots);
    if (mp && existingRoomBots.length > 0 && !hostRole) {
      hostBotsSyncedRef.current = true;
      const hydrated = new Map<string, LocalTank>();
      existingRoomBots.forEach((b) => {
        const bAlive = typeof b.isAlive === 'boolean' ? b.isAlive : Boolean(b.alive && b.hp > 0);
        hydrated.set(b.id, {
          ...b,
          alive: bAlive,
          isAlive: bAlive,
          cooldownUntil: 0,
          isLocal: false,
          targetX: b.x,
          targetY: b.y,
          targetAngle: b.turretAngle ?? b.angle,
        });
      });
      botsRef.current = hydrated;
      powerUpsRef.current = Array.isArray(roomInitialTankState?.powerUps)
        ? roomInitialTankState.powerUps
        : [];
    } else if (!mp || hostRole) {
      hostBotsSyncedRef.current = true;
      const botsMap = new Map<string, LocalTank>();
      if (!mp) {
        const enemyCount = diff === 'easy' ? 3 : diff === 'hard' ? 5 : 4;
        const botHp = diff === 'easy' ? 75 : 100;
        const spawns = [
          { x: 240, y: 240, zx: 240, zy: 420, lane: 0 },
          { x: 590, y: 320, zx: 590, zy: 470, lane: 1 },
          { x: 1010, y: 320, zx: 1010, zy: 470, lane: 2 },
          { x: 1360, y: 240, zx: 1360, zy: 420, lane: 3 },
          { x: 800, y: 250, zx: 960, zy: 420, lane: 2 },
        ];
        for (let i = 0; i < enemyCount; i++) {
          const sp = spawns[i % spawns.length];
          const bid = `bot_${i + 1}`;
          botsMap.set(bid, {
            id: bid,
            name: `Iron Sentinel ${i + 1}`,
            isBot: true,
            team: 'north',
            laneIndex: sp.lane,
            x: sp.x,
            y: sp.y,
            vx: 0,
            vy: 0,
            angle: Math.PI / 2,
            turretAngle: Math.PI / 2,
            hp: botHp,
            maxHp: botHp,
            alive: true,
            isAlive: true,
            kills: 0,
            cooldownUntil: matchActiveAtRef.current + 1200 + i * 350,
            isLocal: false,
            patrolCenterX: sp.zx,
            patrolCenterY: sp.zy,
            aiGoalX: sp.zx,
            aiGoalY: sp.zy,
            aiRetargetAt: matchActiveAtRef.current + 1200 + i * 250,
            updatedAt: nowMs,
            updatedAtMs: nowMs,
          });
        }
      } else if (botRandom) {
        // 5s Random Auto-Filled Smart AI Squad: 1 Allied Wingman + 4 Enemy Defenders spread across distinct lanes
        botsMap.set('ai_ally_1', {
          id: 'ai_ally_1',
          name: 'Ally Wingman',
          isBot: true,
          team: 'south',
          x: 600,
          y: 1090,
          vx: 0,
          vy: 0,
          angle: -Math.PI / 2,
          turretAngle: -Math.PI / 2,
          hp: 100,
          maxHp: 100,
          alive: true,
          isAlive: true,
          kills: 0,
          cooldownUntil: matchActiveAtRef.current + 1000,
          isLocal: false,
          patrolCenterX: 760,
          patrolCenterY: 620,
          aiGoalX: 760,
          aiGoalY: 620,
          aiRetargetAt: matchActiveAtRef.current + 1400,
          updatedAt: nowMs,
          updatedAtMs: nowMs,
        });
        const enemySpawns = [
          { id: 'bot_1', x: 240, y: 240, zx: 240, zy: 440, lane: 0 },
          { id: 'bot_2', x: 590, y: 340, zx: 590, zy: 480, lane: 1 },
          { id: 'bot_3', x: 1010, y: 340, zx: 1010, zy: 480, lane: 2 },
          { id: 'bot_4', x: 1360, y: 240, zx: 1360, zy: 440, lane: 3 },
        ];
        enemySpawns.forEach((sp, idx) => {
          botsMap.set(sp.id, {
            id: sp.id,
            name: `Vanguard Bot ${idx + 1}`,
            isBot: true,
            team: 'north',
            laneIndex: sp.lane,
            x: sp.x,
            y: sp.y,
            vx: 0,
            vy: 0,
            angle: Math.PI / 2,
            turretAngle: Math.PI / 2,
            hp: 100,
            maxHp: 100,
            alive: true,
            isAlive: true,
            kills: 0,
            cooldownUntil: matchActiveAtRef.current + 1200 + idx * 320,
            isLocal: false,
            patrolCenterX: sp.zx,
            patrolCenterY: sp.zy,
            aiGoalX: sp.zx,
            aiGoalY: sp.zy,
            aiRetargetAt: matchActiveAtRef.current + 1400 + idx * 250,
            updatedAt: nowMs,
            updatedAtMs: nowMs,
          });
        });
      } else {
        // Real Multiplayer (Friend / Matched Random / Open Group): bot_1..bot_4 in distinct lanes
        [
          { id: 'bot_1', x: 240, y: 240, zx: 240, zy: 420, lane: 0 },
          { id: 'bot_2', x: 590, y: 340, zx: 590, zy: 460, lane: 1 },
          { id: 'bot_3', x: 1010, y: 340, zx: 1010, zy: 460, lane: 2 },
          { id: 'bot_4', x: 1360, y: 240, zx: 1360, zy: 420, lane: 3 },
        ].forEach((sp, idx) => {
          botsMap.set(sp.id, {
            id: sp.id,
            name: `Vanguard Bot ${idx + 1}`,
            isBot: true,
            team: 'north',
            laneIndex: sp.lane,
            x: sp.x,
            y: sp.y,
            vx: 0,
            vy: 0,
            angle: Math.PI / 2,
            turretAngle: Math.PI / 2,
            hp: 100,
            maxHp: 100,
            alive: true,
            isAlive: true,
            kills: 0,
            cooldownUntil: matchActiveAtRef.current + 1300 + idx * 340,
            isLocal: false,
            patrolCenterX: sp.zx,
            patrolCenterY: sp.zy,
            aiGoalX: sp.zx,
            aiGoalY: sp.zy,
            aiRetargetAt: matchActiveAtRef.current + 1400 + idx * 260,
            updatedAt: nowMs,
            updatedAtMs: nowMs,
          });
        });
      }
      botsRef.current = botsMap;

      // Initial midfield power-ups
      powerUpsRef.current = [
        { id: `pu_${nowMs}_1`, type: 'shield', x: 480, y: 740 },
        { id: `pu_${nowMs}_2`, type: 'rapid', x: 1120, y: 740 },
      ];
    } else {
      // Guest defensive fallback: immediately hydrate default bots so Guest is NEVER stuck on "Syncing Bots..."
      const fallbackMap = buildDefaultTankBotsMap(nowMs);
      const botsMap = new Map<string, LocalTank>();
      Object.values(fallbackMap).forEach((b) => {
        botsMap.set(b.id, {
          ...b,
          cooldownUntil: 0,
          isLocal: false,
          targetX: b.x,
          targetY: b.y,
          targetAngle: b.angle,
        });
      });
      botsRef.current = botsMap;
      hostBotsSyncedRef.current = true;
      powerUpsRef.current = Array.isArray(roomInitialTankState?.powerUps)
        ? roomInitialTankState.powerUps
        : [];
    }

    cameraRef.current = {
      x: clamp(spawnX - 400, 0, ARENA_W - 800),
      y: clamp(spawnY - 260, 0, ARENA_H - 520),
    };

    const initialNorthEnemies = Array.from(botsRef.current.values()).filter(
      (b) => b.alive && b.team === 'north'
    ).length;

    setHudState({
      hp: 100,
      maxHp: 100,
      alive: !spectator,
      enemiesLeft: initialNorthEnemies || 4,
      kills: 0,
      flagUnlocked: false,
      spawnShieldSec: 3,
      shieldSec: 0,
      rapidSec: 0,
      speedSec: 0,
      inBush: false,
      syncingBots: false,
      countdownLabel: '3',
      winnerId: null,
      winnerName: null,
      finished: false,
      didWin: false,
    });

    // Immediately broadcast our spawn (+ Host bots if Host) so both clients sync without delay
    if (mp && !spectator) {
      const tId = window.setTimeout(() => {
        pendingTimersRef.current.delete(tId);
        pushSyncNow(true);
      }, 20);
      pendingTimersRef.current.add(tId);
    }
  }, [pushSyncNow, tankCollidesMap]);

  // Re-initialize when room, active status, or roundStartId changes
  useEffect(() => {
    const rawStartId =
      currentRoom?.tankBattle?.roundStartId ||
      currentRoom?.tankMatch?.roundStartId ||
      currentRoom?.gameState?._startId ||
      'local';
    const startKey = `${currentRoom?.roomCode || 'ai'}_${rawStartId}_${gameMode}_${aiDifficulty}_${isBotFilledRandom ? 'bot' : 'live'}`;
    if (roundStartIdRef.current !== startKey) {
      roundStartIdRef.current = startKey;
      lastSyncedStartIdRef.current = rawStartId;
      initLocalMatch();
    }
  }, [
    currentRoom?.roomCode,
    currentRoom?.tankBattle?.roundStartId,
    currentRoom?.tankMatch?.roundStartId,
    currentRoom?.gameState?._startId,
    gameMode,
    aiDifficulty,
    isBotFilledRandom,
    initLocalMatch,
  ]);

  // Re-broadcast spawn & bots immediately when Guest joins or room membership updates
  useEffect(() => {
    if (!isMultiplayer || !currentRoom || isWaitingSpectator) return;
    const timer = window.setTimeout(() => {
      pushSyncNow(true);
    }, 35);
    return () => window.clearTimeout(timer);
  }, [
    isMultiplayer,
    isWaitingSpectator,
    currentRoom?.roomCode,
    currentRoom?.players.length,
    currentRoom?.guestId,
    pushSyncNow,
  ]);

  // Strict 50ms bi-directional broadcast (P1 <-> P2 Both Ways) via WebRTC DataChannel + Firestore tankMatches/{roomId}
  useEffect(() => {
    const roomCode = currentRoom?.roomCode;
    if (!isMultiplayer || !roomCode || isWaitingSpectator) return;
    const cleanRoomId = normalizeRoomId(String(roomCode));
    const intervalId = window.setInterval(() => {
      if (matchEndRef.current.finished) return;
      const myT = localTankRef.current;
      if (!myT) return;
      const now = Date.now();
      const posePayload: TankSyncedEntity & { uid: string; isAlive: boolean; ts: number } = {
        id: myT.id,
        uid: myT.id,
        name: myT.name,
        color: myT.color || '#06B6D4',
        isBot: false,
        team: myT.team,
        x: Math.round(myT.x),
        y: Math.round(myT.y),
        vx: Math.round(myT.vx || 0),
        vy: Math.round(myT.vy || 0),
        angle: Number(myT.angle.toFixed(2)),
        turretAngle: Number((myT.turretAngle ?? myT.angle).toFixed(2)),
        hp: myT.hp,
        maxHp: myT.maxHp,
        alive: myT.alive,
        isAlive: myT.alive,
        kills: myT.kills,
        spawnProtectionUntil: myT.spawnProtectionUntil || 0,
        shieldUntil: myT.shieldUntil || 0,
        rapidUntil: myT.rapidUntil || 0,
        speedUntil: myT.speedUntil || 0,
        lastSeen: now,
        updatedAt: now,
        updatedAtMs: now,
        ts: now,
      };

      if (propsRef.current.onSendDataChannel) {
        propsRef.current.onSendDataChannel({
          type: 'TANK_POSE',
          roomId: cleanRoomId,
          player: posePayload,
        });
      }

      if (!tankMatchesWriteInFlightRef.current) {
        tankMatchesWriteInFlightRef.current = true;
        void pushTankMatchPlayerPose(cleanRoomId, posePayload).finally(() => {
          tankMatchesWriteInFlightRef.current = false;
        });
      }

      if (document.hidden && isHost) {
        pushSyncNow(false);
      }
    }, SYNC_THROTTLE_MS);
    return () => window.clearInterval(intervalId);
  }, [isMultiplayer, isHost, isWaitingSpectator, currentRoom?.roomCode, pushSyncNow]);

  // Direct WebRTC DataChannel listener for instant P2P 50ms TankBattle poses & shots
  useEffect(() => {
    const roomCode = currentRoom?.roomCode;
    if (!isMultiplayer || !roomCode || !onSubscribeDataChannel) return;
    const cleanRoomId = normalizeRoomId(String(roomCode));
    return onSubscribeDataChannel((msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.roomId && normalizeRoomId(String(msg.roomId)) !== cleanRoomId) return;
      if (msg.type === 'TANK_POSE' && msg.player) {
        applyRemotePlayerUpdate(msg.player, msg.player.uid || msg.player.id);
      } else if (msg.type === 'TANK_SHOT' && msg.shot) {
        const s = msg.shot as TankSyncedShot;
        if (
          s?.id &&
          !isSameUserId(s.ownerId || s.ownerUid || '', propsRef.current.activePlayerId) &&
          !seenShotIdsRef.current.has(s.id)
        ) {
          seenShotIdsRef.current.add(s.id);
          bulletsRef.current.push({
            ...s,
            expiresAtMs: (s.createdAtMs || Date.now()) + 2400,
          });
        }
      }
    });
  }, [isMultiplayer, currentRoom?.roomCode, onSubscribeDataChannel, applyRemotePlayerUpdate]);

  // Apply incoming synced Firestore/WS state without clobbering local player's tank or clearing Guest bots
  useEffect(() => {
    if (!effectiveSyncedState || !isMultiplayer) return;

    const incomingStartId =
      effectiveSyncedState.roundStartId || effectiveSyncedState._startId;
    if (
      incomingStartId &&
      incomingStartId !== lastSyncedStartIdRef.current &&
      !effectiveSyncedState.finished
    ) {
      lastSyncedStartIdRef.current = incomingStartId;
      roundStartIdRef.current = `${currentRoom?.roomCode || 'ai'}_${incomingStartId}_${gameMode}_${aiDifficulty}_${isBotFilledRandom ? 'bot' : 'live'}`;
      initLocalMatch();
      // Do NOT return early — continue below so players & bots in this snapshot apply immediately!
    }

    // 1. Merge additive broken brick tiles (from destroyedBricks, bricks, or broken)
    const incomingBricks = {
      ...(effectiveSyncedState.destroyedBricks || {}),
      ...(effectiveSyncedState.bricks || {}),
      ...(effectiveSyncedState.broken || {}),
    };
    Object.entries(incomingBricks).forEach(([k, val]) => {
      if (val) brokenRef.current[k] = true;
    });

    // 2. Merge claimed power-ups & spawn remote pickup sparks
    if (
      effectiveSyncedState.claimedPowerUps &&
      typeof effectiveSyncedState.claimedPowerUps === 'object'
    ) {
      Object.entries(effectiveSyncedState.claimedPowerUps).forEach(([puId, byKey]) => {
        const alreadySeen = Boolean(claimedPowerUpsRef.current[puId]);
        claimedPowerUpsRef.current[puId] = byKey;
        if (!alreadySeen && byKey !== mySafeKey) {
          const pickedPu = powerUpsRef.current.find((p) => p.id === puId);
          if (pickedPu) {
            spawnExplosion(pickedPu.x, pickedPu.y, '#38BDF8', 8);
          }
        }
        powerUpsRef.current = powerUpsRef.current.filter((p) => p.id !== puId);
      });
    }

    // 3. Merge ALL remote real player tanks (uid !== myUid) strictly honoring ts > 0 recency
    const incomingPlayers = mergeTankMapsByTimestamp(
      effectiveSyncedState.tanks,
      effectiveSyncedState.players
    );
    Object.entries(incomingPlayers).forEach(([key, tData]) => {
      applyRemotePlayerUpdate(tData, key);
    });

    // 4. Spawn remote player shots from both bullets map and shots arrays
    if (effectiveSyncedState.bullets && typeof effectiveSyncedState.bullets === 'object') {
      Object.values(effectiveSyncedState.bullets).forEach((s) => {
        if (!s?.id || isSameUserId(s.ownerId || s.ownerUid || '', activePlayerId)) return;
        if (seenShotIdsRef.current.has(s.id)) return;
        if (Date.now() - (s.createdAtMs || Date.now()) > 2600) return;
        seenShotIdsRef.current.add(s.id);
        bulletsRef.current.push({
          ...s,
          expiresAtMs: (s.createdAtMs || Date.now()) + 2400,
        });
      });
    }
    if (effectiveSyncedState.shots && typeof effectiveSyncedState.shots === 'object') {
      Object.entries(effectiveSyncedState.shots).forEach(([key, shotList]) => {
        if (key === mySafeKey || !Array.isArray(shotList)) return;
        shotList.forEach((s) => {
          if (!s?.id || isSameUserId(s.ownerId || s.ownerUid || '', activePlayerId)) return;
          if (seenShotIdsRef.current.has(s.id)) return;
          seenShotIdsRef.current.add(s.id);
          bulletsRef.current.push({
            ...s,
            expiresAtMs: Date.now() + 2400,
          });
        });
      });
    }

    // 5. Guest receives authoritative bots map (bot_1..bot_4), botShots & powerUps from Host
    if (!isHost) {
      const incomingBotsList = extractBotsList(effectiveSyncedState.bots);
      if (incomingBotsList.length > 0) {
        hostBotsSyncedRef.current = true;
        const nextBots = new Map<string, LocalTank>();
        incomingBotsList.forEach((bData) => {
          const bid = bData.id;
          const prev = botsRef.current.get(bid);
          const bAlive =
            typeof bData.isAlive === 'boolean'
              ? bData.isAlive
              : Boolean(bData.alive && bData.hp > 0);
          nextBots.set(bid, {
            ...bData,
            alive: bAlive,
            isAlive: bAlive,
            cooldownUntil: 0,
            isLocal: false,
            x: prev ? prev.x : bData.x,
            y: prev ? prev.y : bData.y,
            angle: prev ? prev.angle : bData.angle,
            turretAngle: prev ? prev.turretAngle ?? prev.angle : bData.turretAngle ?? bData.angle,
            targetX: bData.x,
            targetY: bData.y,
            targetAngle: bData.turretAngle ?? bData.angle,
          });
        });
        botsRef.current = nextBots;
      } else if (effectiveSyncedState.botsInitialized) {
        hostBotsSyncedRef.current = true;
      }
      if (Array.isArray(effectiveSyncedState.botShots)) {
        effectiveSyncedState.botShots.forEach((s) => {
          if (!s?.id || seenShotIdsRef.current.has(s.id)) return;
          seenShotIdsRef.current.add(s.id);
          bulletsRef.current.push({ ...s, expiresAtMs: Date.now() + 2400 });
        });
      }
      if (Array.isArray(effectiveSyncedState.powerUps)) {
        powerUpsRef.current = effectiveSyncedState.powerUps.filter(
          (p) => !claimedPowerUpsRef.current[p.id]
        );
      }
    } else if (
      effectiveSyncedState.botHits &&
      typeof effectiveSyncedState.botHits === 'object'
    ) {
      // Host applies bot damage hits reported by guest players
      Object.entries(effectiveSyncedState.botHits).forEach(([hitKey, dmg]) => {
        if (seenBotHitIdsRef.current.has(hitKey)) return;
        seenBotHitIdsRef.current.add(hitKey);
        const [botId] = hitKey.split('__');
        const bot = botsRef.current.get(botId);
        if (bot && bot.alive && Number.isFinite(dmg)) {
          bot.hp = Math.max(0, bot.hp - dmg);
          if (bot.hp <= 0) {
            bot.alive = false;
            bot.isAlive = false;
            spawnExplosion(bot.x, bot.y, '#F97316', 18);
          }
        }
      });
    }

    if (typeof effectiveSyncedState.flagUnlocked === 'boolean' && effectiveSyncedState.flagUnlocked) {
      flagUnlockedRef.current = true;
    }

    if (
      effectiveSyncedState.matchRewardClaimedBy?.[mySafeKey] ||
      (effectiveSyncedState.matchRewardClaimed && awardedRef.current)
    ) {
      matchRewardClaimedRef.current = true;
    }

    if (effectiveSyncedState.finished && !matchEndRef.current.finished) {
      matchEndRef.current = {
        finished: true,
        winnerId: effectiveSyncedState.winnerId || null,
        winnerName: effectiveSyncedState.winnerName || 'Commander',
      };
      const isEnemyVictory =
        effectiveSyncedState.winnerId === 'ai_bots' ||
        effectiveSyncedState.winnerId === 'enemy_squadron';
      const didWin = Boolean(effectiveSyncedState.winnerId && !isEnemyVictory);
      const alreadyClaimed =
        awardedRef.current ||
        matchRewardClaimedRef.current ||
        Boolean(effectiveSyncedState.matchRewardClaimedBy?.[mySafeKey]);
      if (!alreadyClaimed && !isWaitingSpectator) {
        awardedRef.current = true;
        matchRewardClaimedRef.current = true;
        if (didWin) soundFx.playWin();
        onMatchFinish(
          didWin ? 'win' : 'loss',
          didWin
            ? `${effectiveSyncedState.winnerName || 'Squadron'} captured North Base Flag`
            : 'Squadron defeated in battle',
          didWin ? 60 : 15
        );
      }
    }
  }, [
    effectiveSyncedState,
    isMultiplayer,
    isHost,
    mySafeKey,
    activePlayerId,
    currentRoom?.roomCode,
    gameMode,
    aiDifficulty,
    isBotFilledRandom,
    isWaitingSpectator,
    initLocalMatch,
    applyRemotePlayerUpdate,
    spawnExplosion,
    onMatchFinish,
  ]);

  const fireLocalShot = useCallback(() => {
    const tank = localTankRef.current;
    const now = Date.now();
    if (
      !tank ||
      !tank.alive ||
      now < countdownEndRef.current ||
      matchEndRef.current.finished ||
      propsRef.current.isWaitingSpectator
    ) {
      return;
    }
    if (now < tank.cooldownUntil) return;
    const isRapid = Boolean(tank.rapidUntil && now < tank.rapidUntil);
    tank.cooldownUntil = now + (isRapid ? RAPID_COOLDOWN_MS : BASE_COOLDOWN_MS);

    const ang = tank.turretAngle ?? tank.angle;
    const muzzleDist = TANK_RADIUS + 8;
    const shotId = `sh_${propsRef.current.mySafeKey}_${now}_${Math.random().toString(36).slice(2, 6)}`;
    const shotObj: TankSyncedShot = {
      id: shotId,
      ownerId: tank.id,
      ownerUid: tank.id,
      team: tank.team,
      x: Math.round(tank.x + Math.cos(ang) * muzzleDist),
      y: Math.round(tank.y + Math.sin(ang) * muzzleDist),
      vx: Math.round(Math.cos(ang) * BULLET_SPEED),
      vy: Math.round(Math.sin(ang) * BULLET_SPEED),
      createdAtMs: now,
    };
    seenShotIdsRef.current.add(shotId);
    newBulletsQueueRef.current.push(shotObj);
    bulletsRef.current.push({
      ...shotObj,
      expiresAtMs: now + 2400,
    });
    soundFx.playDice();
    pushSyncNow(true);
  }, [pushSyncNow]);

  // Keyboard bindings (WASD / Arrow keys + Space to fire)
  useEffect(() => {
    const isTypingTarget = (el: EventTarget | null) => {
      const node = el as HTMLElement | null;
      const tag = node?.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(node?.isContentEditable);
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target)) return;
      if (
        ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space'].includes(e.code)
      ) {
        e.preventDefault();
      }
      keysRef.current.add(e.code);
      if (e.code === 'Space') {
        fireHeldRef.current = true;
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      keysRef.current.delete(e.code);
      if (e.code === 'Space') {
        fireHeldRef.current = false;
      }
    };

    const handleBlur = () => {
      keysRef.current.clear();
      fireHeldRef.current = false;
    };

    window.addEventListener('keydown', handleKeyDown, { passive: false });
    window.addEventListener('keyup', handleKeyUp);
    window.addEventListener('blur', handleBlur);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      window.removeEventListener('blur', handleBlur);
    };
  }, []);

  // Main 60fps requestAnimationFrame Simulation & Canvas Renderer
  useEffect(() => {
    let rafId = 0;
    let lastTs = performance.now();
    let hudTick = 0;

    const moveTankWithCollision = (tank: LocalTank, dx: number, dy: number) => {
      if (dx !== 0) {
        const nextX = tank.x + dx;
        if (!tankCollidesMap(nextX, tank.y)) {
          tank.x = nextX;
        }
      }
      if (dy !== 0) {
        const nextY = tank.y + dy;
        if (!tankCollidesMap(tank.x, nextY)) {
          tank.y = nextY;
        }
      }
    };

    const hasLineOfSight = (x1: number, y1: number, x2: number, y2: number, allowBricks = false): boolean => {
      const dist = Math.hypot(x2 - x1, y2 - y1);
      const steps = Math.max(2, Math.ceil(dist / 24));
      for (let i = 1; i < steps; i++) {
        const t = i / steps;
        const px = x1 + (x2 - x1) * t;
        const py = y1 + (y2 - y1) * t;
        const r = Math.floor(py / TILE);
        const c = Math.floor(px / TILE);
        if (r < 0 || r >= ROWS || c < 0 || c >= COLS) return false;
        const tile = BASE_GRID[r][c];
        if (tile === 'S') return false;
        if (tile === 'B' && !brokenRef.current[`${r}_${c}`] && !allowBricks) return false;
      }
      return true;
    };

    const stepSimulation = (dt: number) => {
      const now = Date.now();
      const {
        isMultiplayer: mp,
        isHost: hostRole,
        activePlayerId: pid,
        isWaitingSpectator: spectator,
      } = propsRef.current;

      const myTank = localTankRef.current;
      if (!myTank) return;

      const isCountingDown = now < countdownEndRef.current;
      const elapsedActiveMs = now - matchActiveAtRef.current;
      const botsReady = !mp || hostRole || hostBotsSyncedRef.current;

      // 1. Local Player Input & Movement (180 px/s, locked during 3..2..1 countdown)
      let moveX = joyVecRef.current.x;
      let moveY = joyVecRef.current.y;
      const keys = keysRef.current;
      if (keys.has('KeyW') || keys.has('ArrowUp')) moveY -= 1;
      if (keys.has('KeyS') || keys.has('ArrowDown')) moveY += 1;
      if (keys.has('KeyA') || keys.has('ArrowLeft')) moveX -= 1;
      if (keys.has('KeyD') || keys.has('ArrowRight')) moveX += 1;

      const mag = Math.hypot(moveX, moveY);
      if (
        !isCountingDown &&
        myTank.alive &&
        !matchEndRef.current.finished &&
        !spectator &&
        mag > 0.08
      ) {
        const nx = moveX / Math.max(1, mag);
        const ny = moveY / Math.max(1, mag);
        const speedBoost = myTank.speedUntil && now < myTank.speedUntil ? 1.45 : 1;
        const spd = TANK_SPEED * speedBoost;
        myTank.vx = nx * spd;
        myTank.vy = ny * spd;
        const targetAng = Math.atan2(ny, nx);
        const diff = angleDiff(myTank.angle, targetAng);
        myTank.angle += diff * Math.min(1, dt * 14);
        myTank.turretAngle = myTank.angle;
        moveTankWithCollision(myTank, myTank.vx * dt, myTank.vy * dt);
      } else {
        myTank.vx = 0;
        myTank.vy = 0;
      }

      if (!isCountingDown && fireHeldRef.current) {
        fireLocalShot();
      }

      // 2. Smooth 60fps position & turret interpolation for ALL remote human tanks (and P2's synced bots)
      const remoteAlpha = 0.35;
      const lerpPosFactor = Math.min(1, dt * 14);
      const lerpAngFactor = Math.min(1, dt * 16);
      remoteTanksRef.current.forEach((rt) => {
        if (!rt.alive) return;
        if (typeof rt.targetX === 'number' && typeof rt.targetY === 'number') {
          const distToTarget = Math.hypot(rt.targetX - rt.x, rt.targetY - rt.y);
          if (distToTarget > 280) {
            rt.x = rt.targetX;
            rt.y = rt.targetY;
          } else {
            rt.x = lerp(rt.x, rt.targetX, remoteAlpha);
            rt.y = lerp(rt.y, rt.targetY, remoteAlpha);
          }
        } else if (!isCountingDown && (rt.vx || rt.vy)) {
          moveTankWithCollision(rt, (rt.vx || 0) * dt * 0.55, (rt.vy || 0) * dt * 0.55);
        }
        if (typeof rt.targetAngle === 'number') {
          rt.angle += angleDiff(rt.angle, rt.targetAngle) * remoteAlpha;
          rt.turretAngle = rt.angle;
        }
      });

      if (mp && !hostRole) {
        botsRef.current.forEach((bot) => {
          if (!bot.alive) return;
          if (typeof bot.targetX === 'number' && typeof bot.targetY === 'number') {
            bot.x += (bot.targetX - bot.x) * lerpPosFactor;
            bot.y += (bot.targetY - bot.y) * lerpPosFactor;
          }
          if (typeof bot.targetAngle === 'number') {
            bot.angle += angleDiff(bot.angle, bot.targetAngle) * lerpAngFactor;
            bot.turretAngle = bot.angle;
          }
        });
      }

      // 2b. Evict disconnected/ghost remote players silent for > 8 seconds
      if (mp && remoteTanksRef.current.size > 0) {
        remoteTanksRef.current.forEach((_, rKey) => {
          const hb = remotePlayerHeartbeatRef.current.get(rKey);
          if (hb && now - hb.localObservedAt > STALE_PLAYER_TIMEOUT_MS) {
            remoteTanksRef.current.delete(rKey);
            remotePlayerHeartbeatRef.current.delete(rKey);
            if (hostRole && !stalePlayerKeysQueueRef.current.includes(rKey)) {
              stalePlayerKeysQueueRef.current.push(rKey);
            }
          }
        });
      }

      // 3. Balanced Smart AI Bots (paused during countdown; Solo AI runs locally; Multiplayer runs on Host)
      // - Enemy bots strictly patrol distinct lanes (lane 0..3) in North/Mid zones (y <= NORTH_BOT_MAX_Y)
      // - NEVER camp or enter South Base spawn area, and ignore spawn-shielded targets
      // - Cap at max 1-2 active attackers pursuing/shooting human players simultaneously with ~1.4s cooldown
      if (!isCountingDown && !matchEndRef.current.finished && (!mp || hostRole)) {
        const allHumans = [
          ...(myTank.alive ? [myTank] : []),
          ...Array.from(remoteTanksRef.current.values()).filter((t) => t.alive),
        ].filter(
          (h) =>
            h.y <= 960 &&
            !(h.spawnProtectionUntil && now < h.spawnProtectionUntil)
        );

        const maxHumanAttackers = propsRef.current.aiDifficulty === 'easy' ? 1 : 2;
        const humanBotCandidates: Array<{ botId: string; dist: number }> = [];
        botsRef.current.forEach((bot) => {
          if (!bot.alive || bot.team !== 'north') return;
          let minD = Infinity;
          allHumans.forEach((h) => {
            const d = Math.hypot(h.x - bot.x, h.y - bot.y);
            if (
              d <= BOT_DETECT_RADIUS &&
              (!isTileBush(h.x, h.y) || d < 140) &&
              d < minD
            ) {
              minD = d;
            }
          });
          if (minD <= BOT_DETECT_RADIUS) {
            humanBotCandidates.push({ botId: bot.id, dist: minD });
          }
        });
        humanBotCandidates.sort((a, b) => a.dist - b.dist);
        const allowedHumanAttackerIds = new Set(
          humanBotCandidates.slice(0, maxHumanAttackers).map((entry) => entry.botId)
        );

        botsRef.current.forEach((bot) => {
          if (!bot.alive) return;

          const laneMatch = bot.id.match(/(\d+)$/);
          const fallbackLane = laneMatch ? (Number(laneMatch[1]) - 1) % 4 : 0;
          const laneIdx = clamp(
            typeof bot.laneIndex === 'number' ? bot.laneIndex : fallbackLane,
            0,
            3
          );
          const [laneMinX, laneMaxX] = LANE_BOUNDS[laneIdx];

          // Collect valid targets strictly within medium detection radius (330px)
          const targets: LocalTank[] = [];
          if (bot.team === 'north') {
            // Only the 1-2 allowed attackers may lock onto exposed human players outside South Base
            if (allowedHumanAttackerIds.has(bot.id)) {
              allHumans.forEach((h) => {
                const d = Math.hypot(h.x - bot.x, h.y - bot.y);
                if (d <= BOT_DETECT_RADIUS && (!isTileBush(h.x, h.y) || d < 140)) {
                  targets.push(h);
                }
              });
            }
            // Also engage nearby allied/opposing bots within detection radius so they split focus
            botsRef.current.forEach((otherB) => {
              if (
                otherB.alive &&
                otherB.team === 'south' &&
                Math.hypot(otherB.x - bot.x, otherB.y - bot.y) <= BOT_DETECT_RADIUS
              ) {
                targets.push(otherB);
              }
            });
          } else {
            // Allied wingman targets North bots within extended sweep radius
            botsRef.current.forEach((otherB) => {
              if (
                otherB.alive &&
                otherB.team === 'north' &&
                Math.hypot(otherB.x - bot.x, otherB.y - bot.y) <= BOT_DETECT_RADIUS + 120
              ) {
                targets.push(otherB);
              }
            });
          }

          let nearestTarget: LocalTank | null = null;
          let nearestDist = Infinity;
          targets.forEach((t) => {
            const d = Math.hypot(t.x - bot.x, t.y - bot.y);
            if (d < nearestDist) {
              nearestDist = d;
              nearestTarget = t;
            }
          });

          // Patrol assigned lane independently; keep North bots out of South Base (y <= NORTH_BOT_MAX_Y)
          if (!bot.aiRetargetAt || now > bot.aiRetargetAt) {
            bot.aiRetargetAt = now + 2000 + Math.random() * 1400;
            if (nearestTarget && nearestDist <= BOT_DETECT_RADIUS) {
              const tgt = nearestTarget as LocalTank;
              if (bot.team === 'north') {
                bot.aiGoalX = clamp(tgt.x, laneMinX - 50, laneMaxX + 50);
                bot.aiGoalY = clamp(tgt.y, 120, NORTH_BOT_MAX_Y - 20);
              } else {
                bot.aiGoalX = tgt.x;
                bot.aiGoalY = tgt.y;
              }
            } else {
              const laneCenterX = (laneMinX + laneMaxX) / 2;
              const zoneX = bot.team === 'north' ? laneCenterX : bot.patrolCenterX ?? 760;
              const zoneY = bot.patrolCenterY ?? (bot.team === 'north' ? 430 : 620);
              if (bot.team === 'north') {
                bot.aiGoalX = clamp(zoneX + (Math.random() - 0.5) * 220, laneMinX, laneMaxX);
                bot.aiGoalY = clamp(zoneY + (Math.random() - 0.5) * 240, 140, NORTH_BOT_MAX_Y - 30);
              } else {
                bot.aiGoalX = clamp(zoneX + (Math.random() - 0.5) * 260, 100, ARENA_W - 100);
                bot.aiGoalY = clamp(zoneY + (Math.random() - 0.5) * 220, 140, ARENA_H - 180);
              }
            }
          }

          // Steer around walls smartly (North bots strictly forbidden below NORTH_BOT_MAX_Y)
          const gx = bot.aiGoalX ?? (laneMinX + laneMaxX) / 2;
          const gy =
            bot.team === 'north'
              ? clamp(bot.aiGoalY ?? 430, 120, NORTH_BOT_MAX_Y)
              : bot.aiGoalY ?? 600;
          const baseAng =
            bot.team === 'north' && bot.y > NORTH_BOT_MAX_Y
              ? -Math.PI / 2
              : Math.atan2(gy - bot.y, gx - bot.x);
          const aiSpeed = bot.team === 'north' ? 128 : 155;
          const probeOffsets = [0, 0.55, -0.55, 1.15, -1.15, 1.85, -1.85, Math.PI];
          let chosenAng = bot.angle;
          let moved = false;

          for (const off of probeOffsets) {
            const tryAng = baseAng + off;
            const stepX = Math.cos(tryAng) * aiSpeed * dt;
            const stepY = Math.sin(tryAng) * aiSpeed * dt;
            const nextProbeY = bot.y + stepY * 3;
            const violatesSouthBoundary =
              bot.team === 'north' && nextProbeY > NORTH_BOT_MAX_Y && stepY > 0;
            if (!violatesSouthBoundary && !tankCollidesMap(bot.x + stepX * 3, nextProbeY)) {
              chosenAng = tryAng;
              moveTankWithCollision(bot, stepX, stepY);
              if (bot.team === 'north' && bot.y > NORTH_BOT_MAX_Y) {
                bot.y = Math.min(bot.y, NORTH_BOT_MAX_Y);
              }
              bot.vx = Math.cos(tryAng) * aiSpeed;
              bot.vy = Math.sin(tryAng) * aiSpeed;
              moved = true;
              break;
            }
          }
          if (!moved) {
            bot.aiRetargetAt = 0;
            bot.vx = 0;
            bot.vy = 0;
          }
          bot.angle += angleDiff(bot.angle, chosenAng) * Math.min(1, dt * 9);
          bot.turretAngle = bot.angle;

          // Tactical AI Shooting logic (~1.4s cooldown & fair bullet speed/damage)
          if (nearestTarget && now >= bot.cooldownUntil && nearestDist <= BOT_DETECT_RADIUS) {
            const tgt = nearestTarget as LocalTank;
            const aimAng = Math.atan2(tgt.y - bot.y, tgt.x - bot.x);
            const steelClear = hasLineOfSight(bot.x, bot.y, tgt.x, tgt.y, true);
            if (steelClear) {
              bot.turretAngle = aimAng;
              const shotDelay =
                propsRef.current.aiDifficulty === 'hard'
                  ? 1200
                  : propsRef.current.aiDifficulty === 'easy'
                  ? 1800
                  : 1400;
              bot.cooldownUntil = now + shotDelay + Math.random() * 250;
              const bShotId = `bsh_${bot.id}_${now}_${Math.random().toString(36).slice(2, 5)}`;
              const spd = bot.team === 'north' ? BOT_BULLET_SPEED : BULLET_SPEED;
              const dmg = bot.team === 'north' ? BOT_BULLET_DAMAGE : 20;
              seenShotIdsRef.current.add(bShotId);
              bulletsRef.current.push({
                id: bShotId,
                ownerId: bot.id,
                team: bot.team,
                x: bot.x + Math.cos(aimAng) * (TANK_RADIUS + 8),
                y: bot.y + Math.sin(aimAng) * (TANK_RADIUS + 8),
                vx: Math.cos(aimAng) * spd,
                vy: Math.sin(aimAng) * spd,
                damage: dmg,
                createdAtMs: now,
                expiresAtMs: now + 2400,
              });
            }
          }
        });

        // Periodic Power-up Spawning (Host/Solo, up to 4 active)
        if (now - lastPowerUpSpawnAtRef.current > 9000 && powerUpsRef.current.length < 4) {
          lastPowerUpSpawnAtRef.current = now;
          const types: TankPowerUpType[] = ['shield', 'rapid', 'speed', 'repair'];
          const spot =
            POWERUP_SPAWN_POINTS[Math.floor(Math.random() * POWERUP_SPAWN_POINTS.length)];
          const occupied = powerUpsRef.current.some(
            (p) => Math.hypot(p.x - spot.x, p.y - spot.y) < 40
          );
          if (!occupied) {
            powerUpsRef.current.push({
              id: `pu_${now}_${Math.random().toString(36).slice(2, 5)}`,
              type: types[Math.floor(Math.random() * types.length)],
              x: spot.x,
              y: spot.y,
            });
          }
        }
      }

      // 4. Power-up Pickups for Local Tank
      if (!isCountingDown && myTank.alive && !spectator) {
        const remainingPu: TankSyncedPowerUp[] = [];
        let pickedId: string | undefined;
        for (const pu of powerUpsRef.current) {
          if (Math.hypot(pu.x - myTank.x, pu.y - myTank.y) < TANK_RADIUS + 18) {
            pickedId = pu.id;
            claimedPowerUpsRef.current[pu.id] = propsRef.current.mySafeKey;
            if (pu.type === 'shield') myTank.shieldUntil = now + 8000;
            else if (pu.type === 'rapid') myTank.rapidUntil = now + 9000;
            else if (pu.type === 'speed') myTank.speedUntil = now + 9000;
            else if (pu.type === 'repair') myTank.hp = Math.min(myTank.maxHp, myTank.hp + 40);
            soundFx.playCapture();
            spawnExplosion(pu.x, pu.y, '#38BDF8', 10);
          } else {
            remainingPu.push(pu);
          }
        }
        powerUpsRef.current = remainingPu;
        if (pickedId) {
          pushSyncNow(true, { claimedPuId: pickedId });
        }
      }

      // 5. Bullet Physics & Collisions (420 px/s)
      const activeBullets: LocalBullet[] = [];
      let shouldImmediateSync = false;

      for (const b of bulletsRef.current) {
        if (now > b.expiresAtMs) {
          if (mp && isSameUserId(b.ownerId, pid)) {
            expiredBulletsQueueRef.current.push(b.id);
          }
          continue;
        }
        b.x += b.vx * dt;
        b.y += b.vy * dt;

        if (b.x < 4 || b.x > ARENA_W - 4 || b.y < 4 || b.y > ARENA_H - 4) {
          if (mp && isSameUserId(b.ownerId, pid)) {
            expiredBulletsQueueRef.current.push(b.id);
          }
          spawnExplosion(b.x, b.y, '#CBD5E1', 5);
          continue;
        }

        const r = Math.floor(b.y / TILE);
        const c = Math.floor(b.x / TILE);
        if (r >= 0 && r < ROWS && c >= 0 && c < COLS) {
          const tile = BASE_GRID[r][c];
          if (tile === 'S') {
            if (mp && isSameUserId(b.ownerId, pid)) {
              expiredBulletsQueueRef.current.push(b.id);
            }
            spawnExplosion(b.x, b.y, '#94A3B8', 6);
            continue;
          }
          if (tile === 'B' && !brokenRef.current[`${r}_${c}`]) {
            const tileKey = `${r}_${c}`;
            brokenRef.current[tileKey] = true;
            if (isSameUserId(b.ownerId, pid) || !mp) {
              newlyBrokenQueueRef.current.push(tileKey);
              if (mp) expiredBulletsQueueRef.current.push(b.id);
              shouldImmediateSync = true;
            }
            spawnExplosion(c * TILE + TILE / 2, r * TILE + TILE / 2, '#EA580C', 12);
            continue;
          }
        }

        // Check hit on Local Player Tank (NEVER allow self/friendly fire or spawn-shield hits)
        let hitSomething = false;
        const isOwnBullet =
          isSameUserId(b.ownerId, myTank.id) ||
          Boolean(b.ownerUid && isSameUserId(b.ownerUid, myTank.id));
        const isFriendlyBullet = b.team === myTank.team;
        const hasSpawnShield = Boolean(
          myTank.spawnProtectionUntil && now < myTank.spawnProtectionUntil
        );
        const canHitLocal =
          myTank.alive &&
          !isCountingDown &&
          now >= matchActiveAtRef.current &&
          !isOwnBullet &&
          !isFriendlyBullet;

        if (canHitLocal && Math.hypot(b.x - myTank.x, b.y - myTank.y) < TANK_RADIUS + BULLET_RADIUS) {
          hitSomething = true;
          if (hasSpawnShield || (myTank.shieldUntil && now < myTank.shieldUntil)) {
            spawnExplosion(b.x, b.y, '#22D3EE', 10);
          } else {
            const dmg =
              typeof b.damage === 'number'
                ? b.damage
                : b.ownerId.startsWith('bot_') || b.ownerId.startsWith('ai_')
                ? BOT_BULLET_DAMAGE
                : 25;
            myTank.hp = Math.max(0, myTank.hp - dmg);
            spawnExplosion(b.x, b.y, '#EF4444', 12);
            soundFx.playError();
            if (myTank.hp <= 0) {
              myTank.alive = false;
              myTank.isAlive = false;
              spawnExplosion(myTank.x, myTank.y, '#F97316', 24);
            }
            shouldImmediateSync = true;
          }
        }

        // Check hit on Bots (Authoritative on Solo/Host; Guest queues bot hit claims)
        if (!hitSomething) {
          botsRef.current.forEach((bot) => {
            if (hitSomething || !bot.alive || isSameUserId(b.ownerId, bot.id)) return;
            if (b.team === bot.team) return;
            if (Math.hypot(b.x - bot.x, b.y - bot.y) < TANK_RADIUS + BULLET_RADIUS) {
              hitSomething = true;
              spawnExplosion(b.x, b.y, '#F59E0B', 10);
              if (!mp || hostRole) {
                bot.hp = Math.max(0, bot.hp - 25);
                if (bot.hp <= 0) {
                  bot.alive = false;
                  bot.isAlive = false;
                  spawnExplosion(bot.x, bot.y, '#F97316', 20);
                  if (isSameUserId(b.ownerId, myTank.id)) {
                    myTank.kills += 1;
                    soundFx.playCapture();
                  }
                }
                shouldImmediateSync = true;
              } else if (isSameUserId(b.ownerId, myTank.id)) {
                // Guest reports hit to Host atomically (Host deducts HP on next sync)
                const hitKey = `${bot.id}__${b.id}`;
                botDamageQueueRef.current[hitKey] = 25;
                myTank.kills += bot.hp <= 25 ? 1 : 0;
                soundFx.playCapture();
                shouldImmediateSync = true;
              }
            }
          });
        }

        // Visual spark when enemy bullet hits a remote teammate tank
        if (!hitSomething && mp) {
          remoteTanksRef.current.forEach((rt) => {
            if (hitSomething || !rt.alive || isSameUserId(b.ownerId, rt.id)) return;
            if (b.team === rt.team) return;
            if (Math.hypot(b.x - rt.x, b.y - rt.y) < TANK_RADIUS + BULLET_RADIUS) {
              hitSomething = true;
              spawnExplosion(b.x, b.y, '#FACC15', 10);
            }
          });
        }

        if (hitSomething) {
          if (mp && isSameUserId(b.ownerId, pid)) {
            expiredBulletsQueueRef.current.push(b.id);
          }
        } else {
          activeBullets.push(b);
        }
      }
      bulletsRef.current = activeBullets;

      // 6. Particles update
      particlesRef.current = particlesRef.current.filter((p) => {
        p.life += dt;
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        return p.life < p.maxLife;
      });

      // 7. Count remaining North Enemies & Live Human Players (Guarded by 3s active match + Host bot sync!)
      let aliveEnemyBots = 0;
      botsRef.current.forEach((bot) => {
        if (bot.alive && bot.hp > 0 && bot.team === 'north') aliveEnemyBots++;
      });

      const enemiesLeft = botsReady ? aliveEnemyBots : 3;
      let alivePlayers = myTank.alive && myTank.hp > 0 ? 1 : 0;
      if (mp) {
        remoteTanksRef.current.forEach((rt) => {
          if (rt.alive && rt.hp > 0) alivePlayers++;
        });
      }

      if (!isCountingDown && elapsedActiveMs >= 3000 && botsReady) {
        if (enemiesLeft === 0 && alivePlayers > 0) {
          if (!flagUnlockedRef.current) {
            flagUnlockedRef.current = true;
            soundFx.playWin();
            shouldImmediateSync = true;
          }
        }

        // Victory: Live player reaches unlocked North Base Flag Zone!
        if (
          !matchEndRef.current.finished &&
          flagUnlockedRef.current &&
          myTank.alive &&
          !spectator &&
          Math.hypot(myTank.x - FLAG_POS.x, myTank.y - FLAG_POS.y) <= FLAG_POS.radius
        ) {
          matchEndRef.current = {
            finished: true,
            winnerId: myTank.id,
            winnerName: myTank.name,
          };
          soundFx.playWin();
          spawnExplosion(FLAG_POS.x, FLAG_POS.y, '#10B981', 30);
          const canClaimReward = !awardedRef.current && !matchRewardClaimedRef.current;
          if (canClaimReward) {
            awardedRef.current = true;
            matchRewardClaimedRef.current = true;
            pushSyncNow(true, {
              winner: { id: myTank.id, name: myTank.name },
              claimReward: true,
            });
            propsRef.current.onMatchFinish(
              'win',
              `Captured North Base Flag (${myTank.kills} kills)`,
              mp ? 60 : 45
            );
          } else {
            pushSyncNow(true, { winner: { id: myTank.id, name: myTank.name } });
          }
        }

        // Defeat: Only trigger after >= 3s active AND all live human players drop to 0 HP
        if (!matchEndRef.current.finished && alivePlayers === 0 && !spectator) {
          matchEndRef.current = {
            finished: true,
            winnerId: 'ai_bots',
            winnerName: 'Enemy Armor Squadron',
          };
          const canClaimParticipation = !awardedRef.current && !matchRewardClaimedRef.current;
          if (mp) {
            pushSyncNow(true, {
              winner: { id: 'ai_bots', name: 'Enemy Armor Squadron' },
              claimReward: canClaimParticipation,
            });
          }
          if (canClaimParticipation) {
            awardedRef.current = true;
            matchRewardClaimedRef.current = true;
            propsRef.current.onMatchFinish(
              'loss',
              `Destroyed in battle (${myTank.kills} kills)`,
              10
            );
          }
        }
      }

      // 8. Smooth Camera Follow (800x520 viewport over 1600x1200 arena)
      let camFocus = myTank;
      if (!myTank.alive) {
        const firstAliveRemote = Array.from(remoteTanksRef.current.values()).find((t) => t.alive);
        if (firstAliveRemote) camFocus = firstAliveRemote;
      }
      const targetCamX = clamp(camFocus.x - 400, 0, ARENA_W - 800);
      const targetCamY = clamp(camFocus.y - 260, 0, ARENA_H - 520);
      cameraRef.current.x += (targetCamX - cameraRef.current.x) * Math.min(1, dt * 8);
      cameraRef.current.y += (targetCamY - cameraRef.current.y) * Math.min(1, dt * 8);

      // 9. Network Sync Tick (50-80ms throttled live pose + 2.5s stationary presence heartbeat)
      if (mp && !spectator) {
        const moving = Math.abs(myTank.vx || 0) > 1 || Math.abs(myTank.vy || 0) > 1;
        const posChanged =
          Math.abs(myTank.x - lastSyncedPoseRef.current.x) >= 2 ||
          Math.abs(myTank.y - lastSyncedPoseRef.current.y) >= 2;
        const rotChanged = Math.abs(angleDiff(lastSyncedPoseRef.current.angle, myTank.angle)) > 0.03;
        const hpChanged = myTank.hp !== lastSyncedPoseRef.current.hp;
        const hasMyBullets = bulletsRef.current.some((b) => isSameUserId(b.ownerId, pid));
        const heartbeatDue = now - lastSyncAtRef.current >= HEARTBEAT_INTERVAL_MS;
        if (shouldImmediateSync || hpChanged) {
          pushSyncNow(true);
        } else if (
          moving ||
          posChanged ||
          rotChanged ||
          hasMyBullets ||
          hostRole ||
          isCountingDown ||
          heartbeatDue
        ) {
          pushSyncNow(false);
        }
      }

      // 10. HUD State Update (~10Hz)
      if (now - hudTick > 95) {
        hudTick = now;
        let countdownLabel: string | null = null;
        const msUntilStart = countdownEndRef.current - now;
        if (msUntilStart > 2000) countdownLabel = '3';
        else if (msUntilStart > 1000) countdownLabel = '2';
        else if (msUntilStart > 0) countdownLabel = '1';
        else if (elapsedActiveMs >= 0 && elapsedActiveMs < 850) countdownLabel = 'FIGHT!';

        const isEnemyWin =
          matchEndRef.current.winnerId === 'ai_bots' ||
          matchEndRef.current.winnerId === 'enemy_squadron';

        setHudState({
          hp: myTank.hp,
          maxHp: myTank.maxHp,
          alive: myTank.alive,
          enemiesLeft,
          kills: myTank.kills,
          flagUnlocked: flagUnlockedRef.current,
          spawnShieldSec:
            !isCountingDown && myTank.spawnProtectionUntil && now < myTank.spawnProtectionUntil
              ? Math.ceil((myTank.spawnProtectionUntil - now) / 1000)
              : 0,
          shieldSec:
            myTank.shieldUntil && now < myTank.shieldUntil
              ? Math.ceil((myTank.shieldUntil - now) / 1000)
              : 0,
          rapidSec:
            myTank.rapidUntil && now < myTank.rapidUntil
              ? Math.ceil((myTank.rapidUntil - now) / 1000)
              : 0,
          speedSec:
            myTank.speedUntil && now < myTank.speedUntil
              ? Math.ceil((myTank.speedUntil - now) / 1000)
              : 0,
          inBush: isTileBush(myTank.x, myTank.y),
          syncingBots: !botsReady,
          countdownLabel,
          winnerId: matchEndRef.current.winnerId,
          winnerName: matchEndRef.current.winnerName,
          finished: matchEndRef.current.finished,
          didWin: Boolean(matchEndRef.current.winnerId && !isEnemyWin),
        });
      }
    };

    const drawTank = (
      ctx: CanvasRenderingContext2D,
      tank: LocalTank,
      primaryColor: string,
      accentColor: string,
      isConcealedSelf: boolean,
      now: number
    ) => {
      ctx.save();
      ctx.translate(tank.x, tank.y);
      if (isConcealedSelf) {
        ctx.globalAlpha = 0.48;
      }

      // Glowing 3s Spawn Protection or Shield aura
      const hasSpawnShield = Boolean(tank.spawnProtectionUntil && now < tank.spawnProtectionUntil);
      const hasPowerShield = Boolean(tank.shieldUntil && now < tank.shieldUntil);
      if (hasSpawnShield || hasPowerShield) {
        const shieldPulse = 0.65 + Math.sin(now * 0.012) * 0.25;
        const auraColor = hasSpawnShield ? '#FACC15' : '#22D3EE';
        ctx.save();
        ctx.shadowColor = auraColor;
        ctx.shadowBlur = 14;
        ctx.beginPath();
        ctx.arc(0, 0, TANK_RADIUS + 8, 0, Math.PI * 2);
        ctx.fillStyle = hasSpawnShield
          ? `rgba(250, 204, 21, ${(shieldPulse * 0.2).toFixed(2)})`
          : `rgba(34, 211, 238, ${(shieldPulse * 0.2).toFixed(2)})`;
        ctx.fill();
        ctx.strokeStyle = auraColor;
        ctx.lineWidth = 2.8;
        ctx.setLineDash([7, 4]);
        ctx.lineDashOffset = -(now * 0.03);
        ctx.stroke();
        ctx.restore();
      }

      ctx.save();
      ctx.rotate(tank.angle);
      // Tracks
      ctx.fillStyle = '#1E293B';
      ctx.fillRect(-16, -15, 32, 6);
      ctx.fillRect(-16, 9, 32, 6);
      ctx.strokeStyle = '#475569';
      ctx.lineWidth = 1;
      ctx.strokeRect(-16, -15, 32, 6);
      ctx.strokeRect(-16, 9, 32, 6);

      // Hull
      ctx.fillStyle = primaryColor;
      ctx.strokeStyle = accentColor;
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.roundRect(-14, -10, 28, 20, 4);
      ctx.fill();
      ctx.stroke();

      // Cannon barrel
      ctx.fillStyle = '#E2E8F0';
      ctx.fillRect(2, -3, 21, 6);
      ctx.fillStyle = '#94A3B8';
      ctx.fillRect(19, -4, 4, 8);

      // Turret cupola
      ctx.fillStyle = accentColor;
      ctx.beginPath();
      ctx.arc(0, 0, 8, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      // Name & HP bar above tank
      ctx.globalAlpha = 1;
      const barW = 34;
      const hpRatio = clamp(tank.hp / Math.max(1, tank.maxHp), 0, 1);
      ctx.fillStyle = 'rgba(15, 23, 42, 0.8)';
      ctx.fillRect(-barW / 2, -28, barW, 5);
      ctx.fillStyle = hpRatio > 0.5 ? '#10B981' : hpRatio > 0.25 ? '#F59E0B' : '#EF4444';
      ctx.fillRect(-barW / 2, -28, barW * hpRatio, 5);

      ctx.font = 'bold 10px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillStyle = '#F8FAFC';
      ctx.fillText(tank.name.split(' ')[0], 0, -32);

      ctx.restore();
    };

    const renderArena = () => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const viewW = 800;
      const viewH = 520;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (canvas.width !== viewW * dpr || canvas.height !== viewH * dpr) {
        canvas.width = viewW * dpr;
        canvas.height = viewH * dpr;
      }

      const now = Date.now();
      const camX = cameraRef.current.x;
      const camY = cameraRef.current.y;
      const myTank = localTankRef.current;

      ctx.save();
      ctx.scale(dpr, dpr);

      // Clear background
      ctx.fillStyle = '#0F172A';
      ctx.fillRect(0, 0, viewW, viewH);

      ctx.save();
      ctx.translate(-camX, -camY);

      // Visible tile range
      const cStart = Math.max(0, Math.floor(camX / TILE));
      const cEnd = Math.min(COLS - 1, Math.ceil((camX + viewW) / TILE));
      const rStart = Math.max(0, Math.floor(camY / TILE));
      const rEnd = Math.min(ROWS - 1, Math.ceil((camY + viewH) / TILE));

      // Ground grid texture
      ctx.fillStyle = '#14202B';
      ctx.fillRect(camX, camY, viewW, viewH);
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.06)';
      ctx.lineWidth = 1;
      for (let c = cStart; c <= cEnd + 1; c++) {
        ctx.beginPath();
        ctx.moveTo(c * TILE, camY);
        ctx.lineTo(c * TILE, camY + viewH);
        ctx.stroke();
      }
      for (let r = rStart; r <= rEnd + 1; r++) {
        ctx.beginPath();
        ctx.moveTo(camX, r * TILE);
        ctx.lineTo(camX + viewW, r * TILE);
        ctx.stroke();
      }

      // South Base Landing Pad Marker
      ctx.fillStyle = 'rgba(37, 99, 235, 0.14)';
      ctx.strokeStyle = 'rgba(96, 165, 250, 0.4)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.roundRect(680, 1030, 240, 120, 16);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#93C5FD';
      ctx.font = 'bold 12px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('SOUTH BASE', 800, 1142);

      // North Base Flag Zone
      ctx.save();
      ctx.beginPath();
      ctx.arc(FLAG_POS.x, FLAG_POS.y, FLAG_POS.radius, 0, Math.PI * 2);
      ctx.fillStyle = flagUnlockedRef.current
        ? 'rgba(16, 185, 129, 0.22)'
        : 'rgba(239, 68, 68, 0.14)';
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = flagUnlockedRef.current ? '#34D399' : '#F87171';
      ctx.setLineDash([8, 6]);
      ctx.stroke();
      ctx.setLineDash([]);

      // Flagpole + Pennant
      ctx.strokeStyle = '#F8FAFC';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(FLAG_POS.x, FLAG_POS.y + 18);
      ctx.lineTo(FLAG_POS.x, FLAG_POS.y - 24);
      ctx.stroke();
      ctx.fillStyle = flagUnlockedRef.current ? '#10B981' : '#EF4444';
      ctx.beginPath();
      ctx.moveTo(FLAG_POS.x + 1, FLAG_POS.y - 24);
      ctx.lineTo(FLAG_POS.x + 28, FLAG_POS.y - 14);
      ctx.lineTo(FLAG_POS.x + 1, FLAG_POS.y - 4);
      ctx.closePath();
      ctx.fill();

      ctx.font = 'bold 11px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillStyle = flagUnlockedRef.current ? '#6EE7B7' : '#FCA5A5';
      ctx.fillText(
        flagUnlockedRef.current ? '🔓 CAPTURE FLAG!' : '🔒 ELIMINATE ENEMIES',
        FLAG_POS.x,
        FLAG_POS.y + 38
      );
      ctx.restore();

      // Render Terrain Tiles (Water, Bridges, Steel, Bricks)
      for (let r = rStart; r <= rEnd; r++) {
        for (let c = cStart; c <= cEnd; c++) {
          const tile = BASE_GRID[r][c];
          const x = c * TILE;
          const y = r * TILE;

          if (tile === 'W') {
            ctx.fillStyle = '#0369A1';
            ctx.fillRect(x, y, TILE, TILE);
            const shimmer = Math.sin(now * 0.004 + c * 0.7 + r) * 0.12 + 0.2;
            ctx.fillStyle = `rgba(125, 211, 252, ${shimmer.toFixed(2)})`;
            ctx.fillRect(x + 4, y + 10, TILE - 12, 4);
            ctx.fillRect(x + 10, y + 26, TILE - 14, 4);
          } else if (tile === 'P') {
            ctx.fillStyle = '#0369A1';
            ctx.fillRect(x, y, TILE, TILE);
            ctx.fillStyle = '#92400E';
            ctx.fillRect(x + 1, y, TILE - 2, TILE);
            ctx.fillStyle = '#B45309';
            for (let p = 2; p < TILE; p += 10) {
              ctx.fillRect(x + 2, y + p, TILE - 4, 6);
            }
            ctx.fillStyle = '#D97706';
            ctx.fillRect(x, y, 3, TILE);
            ctx.fillRect(x + TILE - 3, y, 3, TILE);
          } else if (tile === 'S') {
            ctx.fillStyle = '#475569';
            ctx.fillRect(x + 1, y + 1, TILE - 2, TILE - 2);
            ctx.fillStyle = '#64748B';
            ctx.fillRect(x + 4, y + 4, TILE - 8, TILE - 8);
            ctx.fillStyle = '#CBD5E1';
            ctx.fillRect(x + 6, y + 6, 4, 4);
            ctx.fillRect(x + TILE - 10, y + 6, 4, 4);
            ctx.fillRect(x + 6, y + TILE - 10, 4, 4);
            ctx.fillRect(x + TILE - 10, y + TILE - 10, 4, 4);
          } else if (tile === 'B' && !brokenRef.current[`${r}_${c}`]) {
            ctx.fillStyle = '#7C2D12';
            ctx.fillRect(x + 1, y + 1, TILE - 2, TILE - 2);
            ctx.fillStyle = '#C2410C';
            ctx.fillRect(x + 2, y + 3, 17, 10);
            ctx.fillRect(x + 21, y + 3, 17, 10);
            ctx.fillRect(x + 2, y + 15, 9, 10);
            ctx.fillRect(x + 13, y + 15, 16, 10);
            ctx.fillRect(x + 31, y + 15, 7, 10);
            ctx.fillRect(x + 2, y + 27, 17, 10);
            ctx.fillRect(x + 21, y + 27, 17, 10);
          }
        }
      }

      // Render Power-Ups
      powerUpsRef.current.forEach((pu) => {
        const pulse = 1 + Math.sin(now * 0.006) * 0.1;
        ctx.save();
        ctx.translate(pu.x, pu.y);
        ctx.scale(pulse, pulse);
        const col =
          pu.type === 'shield'
            ? '#06B6D4'
            : pu.type === 'rapid'
            ? '#F59E0B'
            : pu.type === 'speed'
            ? '#10B981'
            : '#F43F5E';
        ctx.fillStyle = col;
        ctx.beginPath();
        ctx.arc(0, 0, 14, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#FFFFFF';
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.fillStyle = '#FFFFFF';
        ctx.font = 'bold 12px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const glyph =
          pu.type === 'shield'
            ? 'S'
            : pu.type === 'rapid'
            ? '⚡'
            : pu.type === 'speed'
            ? '»'
            : '+';
        ctx.fillText(glyph, 0, 1);
        ctx.restore();
      });

      // Render Bots & Remote Tanks (hidden if inside Camouflage Bush and far from local player)
      const shouldHideInBush = (t: LocalTank) => {
        if (!isTileBush(t.x, t.y)) return false;
        if (!myTank || !myTank.alive) return false;
        return Math.hypot(t.x - myTank.x, t.y - myTank.y) > 155;
      };

      botsRef.current.forEach((bot) => {
        if (!bot.alive || shouldHideInBush(bot)) return;
        const isAlly = bot.team === 'south';
        drawTank(
          ctx,
          bot,
          isAlly ? '#10B981' : '#DC2626',
          isAlly ? '#6EE7B7' : '#FCA5A5',
          false,
          now
        );
      });

      let remoteColorIdx = 0;
      remoteTanksRef.current.forEach((rt) => {
        if (!rt.alive) return;
        const remotePrimary =
          rt.color && rt.color !== '#06B6D4'
            ? rt.color
            : remoteColorIdx % 2 === 0
            ? '#10B981'
            : '#F59E0B';
        const remoteAccent = remotePrimary === '#F59E0B' ? '#FDE68A' : '#6EE7B7';
        remoteColorIdx += 1;
        drawTank(ctx, rt, remotePrimary, remoteAccent, isTileBush(rt.x, rt.y), now);
      });

      // Render Local Player Tank (Cyan #06B6D4 for immediate self identification)
      if (myTank && myTank.alive) {
        drawTank(
          ctx,
          myTank,
          '#06B6D4',
          '#A5F3FC',
          isTileBush(myTank.x, myTank.y),
          now
        );
      }

      // Render Bullets
      bulletsRef.current.forEach((b) => {
        ctx.fillStyle = b.team === 'south' ? '#38BDF8' : '#FB7185';
        ctx.beginPath();
        ctx.arc(b.x, b.y, BULLET_RADIUS, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#FFFFFF';
        ctx.beginPath();
        ctx.arc(b.x, b.y, 2.2, 0, Math.PI * 2);
        ctx.fill();
      });

      // Render Camouflage Bushes OVER tanks (concealment canopy)
      for (let r = rStart; r <= rEnd; r++) {
        for (let c = cStart; c <= cEnd; c++) {
          if (BASE_GRID[r][c] === 'C') {
            const x = c * TILE;
            const y = r * TILE;
            ctx.fillStyle = 'rgba(21, 128, 61, 0.84)';
            ctx.beginPath();
            ctx.arc(x + 14, y + 16, 13, 0, Math.PI * 2);
            ctx.arc(x + 27, y + 15, 12, 0, Math.PI * 2);
            ctx.arc(x + 20, y + 27, 13, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = 'rgba(74, 222, 128, 0.35)';
            ctx.beginPath();
            ctx.arc(x + 18, y + 18, 7, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }

      // Render Explosion / Hit Particles
      particlesRef.current.forEach((p) => {
        const alpha = clamp(1 - p.life / p.maxLife, 0, 1);
        ctx.globalAlpha = alpha;
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
        ctx.fill();
      });
      ctx.globalAlpha = 1;

      ctx.restore(); // end camera translate

      // Tactical Minimap (top-right inside viewport)
      const mmW = 136;
      const mmH = 102;
      const mmX = viewW - mmW - 10;
      const mmY = 10;
      ctx.fillStyle = 'rgba(15, 23, 42, 0.84)';
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.45)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.roundRect(mmX, mmY, mmW, mmH, 8);
      ctx.fill();
      ctx.stroke();

      const sx = mmW / ARENA_W;
      const sy = mmH / ARENA_H;
      // River strip on minimap
      ctx.fillStyle = 'rgba(14, 165, 233, 0.55)';
      ctx.fillRect(mmX, mmY + 14 * TILE * sy, mmW, 2 * TILE * sy);
      // Flag on minimap
      ctx.fillStyle = flagUnlockedRef.current ? '#10B981' : '#EF4444';
      ctx.beginPath();
      ctx.arc(mmX + FLAG_POS.x * sx, mmY + FLAG_POS.y * sy, 4, 0, Math.PI * 2);
      ctx.fill();

      // Bots & Connected Players on minimap (unless concealed in bush)
      botsRef.current.forEach((bot) => {
        if (!bot.alive || isTileBush(bot.x, bot.y)) return;
        ctx.fillStyle = bot.team === 'south' ? '#34D399' : '#F87171';
        ctx.beginPath();
        ctx.arc(mmX + bot.x * sx, mmY + bot.y * sy, 2.8, 0, Math.PI * 2);
        ctx.fill();
      });
      let mmRemoteIdx = 0;
      remoteTanksRef.current.forEach((rt) => {
        if (!rt.alive) return;
        ctx.fillStyle =
          rt.color && rt.color !== '#06B6D4'
            ? rt.color
            : mmRemoteIdx % 2 === 0
            ? '#10B981'
            : '#F59E0B';
        mmRemoteIdx += 1;
        ctx.beginPath();
        ctx.arc(mmX + rt.x * sx, mmY + rt.y * sy, 3.4, 0, Math.PI * 2);
        ctx.fill();
      });
      if (myTank && myTank.alive) {
        ctx.fillStyle = '#06B6D4';
        ctx.beginPath();
        ctx.arc(mmX + myTank.x * sx, mmY + myTank.y * sy, 3.6, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.restore();
    };

    const tick = (ts: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (ts - lastTs) / 1000));
      lastTs = ts;
      stepSimulation(dt);
      renderArena();
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(rafId);
      pendingTimersRef.current.forEach((tId) => window.clearTimeout(tId));
      pendingTimersRef.current.clear();
      keysRef.current.clear();
      joyVecRef.current = { x: 0, y: 0 };
      fireHeldRef.current = false;
      joyPointerIdRef.current = null;
      firePointerIdRef.current = null;
    };
  }, [fireLocalShot, isTileBush, pushSyncNow, spawnExplosion, tankCollidesMap]);

  // Virtual Joystick Pointer Handlers (touch & mouse friendly)
  const updateJoystickFromPointer = (clientX: number, clientY: number) => {
    const el = joyWrapRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const maxR = rect.width * 0.36;
    const dx = clientX - cx;
    const dy = clientY - cy;
    const dist = Math.hypot(dx, dy);
    const clampedDist = Math.min(maxR, dist);
    const ang = Math.atan2(dy, dx);
    const kx = dist > 2 ? Math.cos(ang) * clampedDist : 0;
    const ky = dist > 2 ? Math.sin(ang) * clampedDist : 0;
    joyVecRef.current = {
      x: dist > 6 ? kx / maxR : 0,
      y: dist > 6 ? ky / maxR : 0,
    };
    setJoyKnob({ x: kx, y: ky, active: true });
  };

  const resetJoystick = () => {
    joyPointerIdRef.current = null;
    joyVecRef.current = { x: 0, y: 0 };
    setJoyKnob({ x: 0, y: 0, active: false });
  };

  const handlePlayAgain = () => {
    if (isMultiplayer) {
      onRequestRematch();
    } else {
      initLocalMatch();
    }
  };

  return (
    <div
      onContextMenu={(e) => e.preventDefault()}
      className="w-full max-w-4xl mx-auto space-y-3 select-none touch-none overscroll-none"
    >
      {/* Top Tactical HUD Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 rounded-2xl bg-slate-900 text-white border border-slate-700/80 shadow-sm">
        <div className="flex flex-wrap items-center gap-3">
          {/* HP Meter */}
          <div className="flex items-center gap-2">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
              Armor HP
            </span>
            <div className="w-24 h-2.5 bg-slate-800 rounded-full overflow-hidden border border-slate-700">
              <div
                className={`h-full transition-all duration-150 ${
                  hudState.hp > 50
                    ? 'bg-emerald-500'
                    : hudState.hp > 25
                    ? 'bg-amber-500'
                    : 'bg-red-500'
                }`}
                style={{ width: `${Math.max(0, Math.min(100, (hudState.hp / hudState.maxHp) * 100))}%` }}
              />
            </div>
            <span className="font-mono text-xs font-black tabular-nums">
              {hudState.hp}/{hudState.maxHp}
            </span>
          </div>

          <div className="h-4 w-px bg-slate-700 hidden sm:block" />

          {/* Enemies & Kills */}
          <div className="flex items-center gap-3 text-xs font-bold font-mono tabular-nums">
            <span className="text-rose-400">
              {hudState.syncingBots ? 'Syncing Bots...' : `Enemies: ${hudState.enemiesLeft}`}
            </span>
            <span className="text-sky-400">Kills: {hudState.kills}</span>
          </div>

          {/* Active Power-Up & Spawn Shield Timers */}
          <div className="flex items-center gap-1.5">
            {hudState.spawnShieldSec > 0 && hudState.alive && (
              <span className="px-2 py-0.5 rounded-lg bg-amber-500/20 border border-amber-400/50 text-amber-200 text-[10px] font-bold flex items-center gap-1 tabular-nums">
                <Shield className="w-3 h-3" /> Spawn Shield {hudState.spawnShieldSec}s
              </span>
            )}
            {hudState.shieldSec > 0 && (
              <span className="px-2 py-0.5 rounded-lg bg-cyan-500/20 border border-cyan-400/50 text-cyan-200 text-[10px] font-bold flex items-center gap-1 tabular-nums">
                <Shield className="w-3 h-3" /> {hudState.shieldSec}s
              </span>
            )}
            {hudState.rapidSec > 0 && (
              <span className="px-2 py-0.5 rounded-lg bg-amber-500/20 border border-amber-400/50 text-amber-200 text-[10px] font-bold flex items-center gap-1 tabular-nums">
                <Flame className="w-3 h-3" /> {hudState.rapidSec}s
              </span>
            )}
            {hudState.speedSec > 0 && (
              <span className="px-2 py-0.5 rounded-lg bg-emerald-500/20 border border-emerald-400/50 text-emerald-200 text-[10px] font-bold flex items-center gap-1 tabular-nums">
                <Zap className="w-3 h-3" /> {hudState.speedSec}s
              </span>
            )}
            {hudState.inBush && hudState.alive && (
              <span className="px-2 py-0.5 rounded-lg bg-emerald-600/30 border border-emerald-500/50 text-emerald-200 text-[10px] font-bold">
                HIDDEN
              </span>
            )}
          </div>
        </div>

        {/* Flag Objective Status + Reset */}
        <div className="flex items-center gap-2 ml-auto">
          <div
            className={`px-2.5 py-1 rounded-xl text-[11px] font-extrabold flex items-center gap-1.5 border ${
              hudState.flagUnlocked
                ? 'bg-emerald-500/20 border-emerald-400 text-emerald-300'
                : 'bg-slate-800 border-slate-700 text-amber-300'
            }`}
          >
            {hudState.flagUnlocked ? (
              <Unlock className="w-3.5 h-3.5" />
            ) : (
              <Lock className="w-3.5 h-3.5" />
            )}
            <span>{hudState.flagUnlocked ? 'Flag Unlocked — Capture North Base!' : 'North Flag Locked'}</span>
          </div>

          <button
            type="button"
            onClick={handlePlayAgain}
            className="px-2.5 py-1.5 min-h-[34px] rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold flex items-center gap-1 border border-slate-700 transition-colors"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Reset</span>
          </button>
        </div>
      </div>

      {/* Main 1600x1200 Camera-Following Canvas Viewport */}
      <div className="relative w-full rounded-3xl overflow-hidden border-2 border-slate-800 bg-slate-950 shadow-2xl touch-none select-none">
        <canvas
          ref={canvasRef}
          onClick={() => fireLocalShot()}
          className="w-full h-auto block aspect-[800/520] cursor-crosshair touch-none select-none"
        />

        {/* Synchronized 3... 2... 1... FIGHT! Countdown Overlay */}
        {hudState.countdownLabel && !hudState.finished && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-slate-950/35">
            <div className="px-8 py-4 rounded-3xl bg-slate-900/90 border-2 border-amber-400/70 shadow-2xl text-center animate-in zoom-in-95">
              <p className="text-[11px] uppercase tracking-widest font-extrabold text-amber-300 mb-1">
                {hudState.countdownLabel === 'FIGHT!' ? 'Shield Active · Go!' : 'Deploying Squadron'}
              </p>
              <p
                className={`text-4xl sm:text-5xl font-black tracking-tight ${
                  hudState.countdownLabel === 'FIGHT!' ? 'text-emerald-400' : 'text-white'
                }`}
              >
                {hudState.countdownLabel}
              </p>
            </div>
          </div>
        )}

        {/* Spectator / Destroyed Notice Overlay (Non-blocking in multiplayer until round ends) */}
        {!hudState.alive && !hudState.finished && (
          <div className="absolute top-3 left-3 px-3 py-1.5 rounded-xl bg-slate-900/90 border border-rose-500/50 text-rose-200 text-xs font-bold">
            {isWaitingSpectator
              ? 'Waiting Seat — Watching Live Tank Battle'
              : 'Tank Destroyed — Spectating Teammates'}
          </div>
        )}

        {/* Victory / Defeat Modal Overlay */}
        {hudState.finished && (
          <div className="absolute inset-0 bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-4 animate-in fade-in">
            <div className="w-full max-w-sm bg-slate-900 border border-slate-700 rounded-3xl p-6 text-center text-white shadow-2xl space-y-4">
              <div
                className={`w-14 h-14 mx-auto rounded-2xl flex items-center justify-center ${
                  hudState.didWin
                    ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-400/40'
                    : 'bg-rose-500/20 text-rose-400 border border-rose-400/40'
                }`}
              >
                {hudState.didWin ? <Trophy className="w-7 h-7" /> : <Flag className="w-7 h-7" />}
              </div>

              <div>
                <h4 className="text-lg font-black">
                  {hudState.didWin ? 'North Base Flag Captured!' : 'Battle Complete'}
                </h4>
                <p className="text-xs text-slate-300 mt-1">
                  {hudState.didWin
                    ? `You eliminated ${hudState.kills} enemy tanks and captured the Flag.`
                    : `${hudState.winnerName || 'Enemy Squadron'} secured the battleground.`}
                </p>
              </div>

              <button
                type="button"
                onClick={handlePlayAgain}
                className="w-full py-3 min-h-[44px] rounded-xl bg-emerald-500 hover:bg-emerald-600 text-slate-950 font-black text-xs shadow-lg transition-colors flex items-center justify-center gap-2"
              >
                <RotateCcw className="w-4 h-4" />
                <span>Play Again</span>
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Responsive Mobile Virtual Joystick + Fire Control Bar (and Desktop Keyboard Legend) */}
      <div className="flex items-center justify-between gap-4 px-3 py-3 rounded-2xl bg-slate-900/95 border border-slate-800 text-white">
        {/* Left: Smooth Touch Virtual Joystick */}
        <div className="flex items-center gap-3">
          <div
            ref={joyWrapRef}
            onPointerDown={(e) => {
              e.preventDefault();
              e.currentTarget.setPointerCapture(e.pointerId);
              joyPointerIdRef.current = e.pointerId;
              updateJoystickFromPointer(e.clientX, e.clientY);
            }}
            onPointerMove={(e) => {
              if (joyPointerIdRef.current === e.pointerId) {
                updateJoystickFromPointer(e.clientX, e.clientY);
              }
            }}
            onPointerUp={(e) => {
              if (joyPointerIdRef.current === e.pointerId) {
                resetJoystick();
              }
            }}
            onPointerCancel={resetJoystick}
            className="relative w-24 h-24 rounded-full bg-slate-800 border-2 border-slate-600 flex items-center justify-center touch-none select-none cursor-grab active:cursor-grabbing shrink-0"
            aria-label="Move Tank Joystick"
          >
            <div className="w-12 h-12 rounded-full border border-slate-700/80 pointer-events-none" />
            <div
              className={`absolute w-10 h-10 rounded-full shadow-md pointer-events-none transition-transform duration-75 ${
                joyKnob.active ? 'bg-sky-400' : 'bg-slate-400'
              }`}
              style={{
                transform: `translate(${joyKnob.x}px, ${joyKnob.y}px)`,
              }}
            />
          </div>

          <div className="hidden sm:block text-[11px] text-slate-300 space-y-1">
            <p className="font-bold text-white">Controls & Power-Ups</p>
            <p>
              <span className="px-1.5 py-0.5 rounded bg-slate-800 border border-slate-700 font-mono text-[10px]">
                WASD
              </span>{' '}
              /{' '}
              <span className="px-1.5 py-0.5 rounded bg-slate-800 border border-slate-700 font-mono text-[10px]">
                Arrows
              </span>{' '}
              Drive ·{' '}
              <span className="px-1.5 py-0.5 rounded bg-slate-800 border border-slate-700 font-mono text-[10px]">
                Space
              </span>{' '}
              Fire
            </p>
            <p className="text-slate-400 flex items-center gap-2">
              <span className="inline-flex items-center gap-0.5 text-cyan-300">
                <Shield className="w-3 h-3" /> Shield
              </span>
              <span className="inline-flex items-center gap-0.5 text-amber-300">
                <Flame className="w-3 h-3" /> Rapid
              </span>
              <span className="inline-flex items-center gap-0.5 text-emerald-300">
                <Zap className="w-3 h-3" /> Speed
              </span>
              <span className="inline-flex items-center gap-0.5 text-rose-300">
                <Wrench className="w-3 h-3" /> Repair
              </span>
            </p>
          </div>
        </div>

        {/* Right: Large Mobile/Touch Fire Button (independent multi-touch pointerId capture) */}
        <button
          type="button"
          onPointerDown={(e) => {
            e.preventDefault();
            e.currentTarget.setPointerCapture(e.pointerId);
            firePointerIdRef.current = e.pointerId;
            fireHeldRef.current = true;
            fireLocalShot();
          }}
          onPointerUp={(e) => {
            if (firePointerIdRef.current === e.pointerId) {
              firePointerIdRef.current = null;
              fireHeldRef.current = false;
            }
          }}
          onPointerCancel={(e) => {
            if (firePointerIdRef.current === e.pointerId) {
              firePointerIdRef.current = null;
              fireHeldRef.current = false;
            }
          }}
          onLostPointerCapture={() => {
            firePointerIdRef.current = null;
            fireHeldRef.current = false;
          }}
          disabled={!hudState.alive || hudState.finished || isWaitingSpectator}
          className="px-6 py-4 min-w-[116px] min-h-[64px] rounded-2xl bg-gradient-to-br from-rose-500 to-orange-600 hover:from-rose-400 hover:to-orange-500 active:scale-95 disabled:opacity-40 text-white font-black text-sm shadow-lg shadow-rose-900/40 flex items-center justify-center gap-2 touch-none select-none shrink-0"
        >
          <Crosshair className="w-5 h-5" />
          <span>FIRE</span>
        </button>
      </div>
    </div>
  );
};
