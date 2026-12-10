/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Tank Battle 2D — "Battle to Save & Capture Flag"
 * 1600x1200 Camera-Following Top-Down Tactical Tank Arena
 * Powered by symmetric TankMultiplayerEngine (WebRTC "tank-live-sync" + Firestore tank_live_rooms/{roomId})
 */

import React, { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import {
  AIDifficulty,
  GameMode,
  MultiplayerRoom,
  TankBattleSyncedState,
  TankPowerUpType,
  TankSyncedPowerUp,
  TankSyncedShot,
} from '../../types/multiplayer';
import {
  buildDefaultTankBotsMap,
  isSameUserId,
} from '../../lib/firebase';
import {
  TankBotLiveEntry,
  TankLiveSyncStats,
  TankPlayerLiveEntry,
  TankRole,
  useTankMultiplayerEngine,
} from '../../hooks/useTankMultiplayerEngine';
import { soundFx } from '../../utils/soundFx';
import {
  Shield,
  Zap,
  Flame,
  RotateCcw,
  Trophy,
  Flag,
  Lock,
  Unlock,
  Crosshair,
  Wifi,
} from 'lucide-react';

const ARENA_W = 1600;
const ARENA_H = 1200;
const TILE = 40;
const COLS = ARENA_W / TILE; // 40
const ROWS = ARENA_H / TILE; // 30

const TANK_RADIUS = 17;
const TANK_SPEED = 180; // px/s
const BULLET_SPEED = 420; // px/s
const BOT_BULLET_SPEED = 320; // px/s
const BOT_BULLET_DAMAGE = 15;
const BOT_DETECT_RADIUS = 390;
const NORTH_BOT_MAX_Y = 930; // Allow patrolling across bridge into mid-field while keeping out of South Base spawn
const RIVER_TOP_Y = 14 * TILE; // 560
const RIVER_BOTTOM_Y = 16 * TILE; // 640
const BRIDGE_CENTER_Y = 15 * TILE; // 600
const BRIDGE_CROSSINGS = [
  { minX: 200, maxX: 320, cx: 260 },
  { minX: 680, maxX: 920, cx: 800 },
  { minX: 1280, maxX: 1400, cx: 1340 },
] as const;
const LANE_BOUNDS: ReadonlyArray<readonly [number, number]> = [
  [80, 390],
  [410, 810],
  [790, 1190],
  [1210, 1520],
];

const ACTIVE_PLAYER_WINDOW_MS = 15000;
const BULLET_RADIUS = 5;
const BASE_COOLDOWN_MS = 420;
const RAPID_COOLDOWN_MS = 190;
const FLAG_POS = { x: 800, y: 110, radius: 64 };
const PLAYER_COLORS = ['#06B6D4', '#F59E0B', '#10B981', '#A855F7'];

type TileType = 'E' | 'S' | 'B' | 'W' | 'P' | 'C';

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
  myRole?: TankRole;
  activePlayerId: string;
  activePlayerPhone?: string;
  activePlayerName: string;
  isWaitingSpectator?: boolean;
  syncedState: TankBattleSyncedState | null;
  onFastSync?: (state: TankBattleSyncedState) => void;
  onSendDataChannel?: (payload: unknown) => void;
  onSubscribeDataChannel?: (listener: (data: any, fromPeerId: string) => void) => () => void;
  onLiveSyncStatusChange?: (status: TankLiveSyncStats) => void;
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

  // Horizontal River across center (rows 14-15) with wide Center Bridge & 2 tactical side bridges
  setRect(14, 0, 15, COLS - 1, 'W');
  setRect(14, 5, 15, 7, 'P');
  setRect(14, 17, 15, 22, 'P');
  setRect(14, 32, 15, 34, 'P');

  // North Base Flag Fortification
  setRect(1, 16, 1, 23, 'S');
  setRect(2, 16, 4, 16, 'B');
  setRect(2, 23, 4, 23, 'B');
  setRect(5, 17, 5, 18, 'B');
  setRect(5, 21, 5, 22, 'B');

  // North Steel Bunkers & Brick Lanes (leave center bridge corridor cols 17-22 wide open)
  setRect(7, 8, 8, 9, 'S');
  setRect(7, 30, 8, 31, 'S');
  setRect(8, 13, 9, 14, 'B');
  setRect(8, 25, 9, 26, 'B');
  setRect(10, 4, 11, 6, 'B');
  setRect(10, 14, 11, 15, 'B');
  setRect(10, 24, 11, 25, 'B');
  setRect(10, 33, 11, 35, 'B');

  // South Steel & Brick Cover (clear highway onto Center Bridge)
  setRect(18, 12, 19, 13, 'S');
  setRect(18, 26, 19, 27, 'S');
  setRect(19, 5, 20, 7, 'B');
  setRect(19, 32, 20, 34, 'B');
  setRect(20, 14, 21, 15, 'B');
  setRect(20, 24, 21, 25, 'B');
  setRect(23, 10, 24, 11, 'B');
  setRect(23, 28, 24, 29, 'B');
  setRect(25, 17, 25, 22, 'B');
  setRect(26, 7, 27, 7, 'S');
  setRect(26, 32, 27, 32, 'S');

  // Camouflage Bushes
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
  { x: 1120, y: 740 },
];

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function lerp(current: number, target: number, alpha: number): number {
  return current + (target - current) * alpha;
}

function angleDiff(a: number, b: number): number {
  let d = b - a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

export const TankBattleGame: React.FC<TankBattleGameProps> = ({
  gameMode,
  aiDifficulty,
  currentRoom,
  myRole,
  activePlayerId,
  activePlayerPhone: _activePlayerPhone,
  activePlayerName,
  isWaitingSpectator = false,
  syncedState,
  onFastSync,
  onSendDataChannel,
  onSubscribeDataChannel,
  onLiveSyncStatusChange,
  onRequestRematch,
  onMatchFinish,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const minimapRef = useRef<HTMLCanvasElement | null>(null);
  const joyWrapRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<{ w: number; h: number }>({ w: 800, h: 430 });

  const isMultiplayer = Boolean(currentRoom && gameMode !== 'ai');
  const isBotFilledRandom = Boolean(currentRoom?.isBotMatch);

  const resolvedRole: TankRole = useMemo(() => {
    if (myRole === 'P1' || myRole === 'P2') return myRole;
    if (!currentRoom) return 'P1';
    const p1Id = currentRoom.player1Id || currentRoom.hostId || currentRoom.players[0]?.id || '';
    return p1Id && isSameUserId(activePlayerId, p1Id) ? 'P1' : 'P2';
  }, [myRole, currentRoom, activePlayerId]);

  const isBotSimOwner = !isMultiplayer || resolvedRole === 'P1';
  const myPlayerKey = resolvedRole;

  // HUD State (~10Hz)
  const [hudState, setHudState] = useState({
    hp: 100,
    maxHp: 100,
    alive: true,
    enemiesLeft: 4,
    kills: 0,
    flagUnlocked: false,
    spawnShieldSec: 3,
    shieldSec: 0,
    rapidSec: 0,
    speedSec: 0,
    inBush: false,
    countdownLabel: '3' as string | null,
    winnerId: null as string | null,
    winnerName: null as string | null,
    finished: false,
    didWin: false,
    activeTanks: 1,
    expectedTanks: isMultiplayer ? Math.max(2, currentRoom?.players.length || 2) : 1,
  });

  const [joyKnob, setJoyKnob] = useState({ x: 0, y: 0, active: false });

  // Input & Simulation Refs
  const keysRef = useRef<Set<string>>(new Set());
  const joyVecRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const fireHeldRef = useRef(false);
  const joyPointerIdRef = useRef<number | null>(null);
  const firePointerIdRef = useRef<number | null>(null);

  const bulletsRef = useRef<LocalBullet[]>([]);
  const particlesRef = useRef<Particle[]>([]);
  const cameraRef = useRef<{ x: number; y: number }>({ x: 400, y: 650 });
  const localCooldownUntilRef = useRef(0);
  const seenBotHitsRef = useRef<Set<string>>(new Set());
  const awardedRef = useRef(false);
  const lastPowerUpSpawnAtRef = useRef(0);
  const countdownEndRef = useRef<number>(Date.now() + 3000);
  const matchActiveAtRef = useRef<number>(Date.now() + 3000);
  const roundKeyRef = useRef<string>('');
  const blurredOnActiveRef = useRef(false);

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

  const initMatchRef = useRef<() => void>(() => {});

  const { engine, playersByKey, botsByKey } = useTankMultiplayerEngine({
    roomId: currentRoom?.roomCode,
    isMultiplayer,
    isSpectator: isWaitingSpectator,
    myRole: resolvedRole,
    myPlayerKey,
    myDisplayName: activePlayerName || 'Commander',
    expectedPlayersCount: isMultiplayer ? Math.max(2, currentRoom?.players.length || 2) : 1,
    sendDataChannel: onSendDataChannel,
    subscribeDataChannel: onSubscribeDataChannel,
    onFastSync,
    callbacks: {
      onRoundReset: (newRoundId, syncedCountdown) => {
        const expectedKey = `${currentRoom?.roomCode || 'ai'}_${newRoundId}_${gameMode}_${aiDifficulty}_${isBotFilledRandom ? 'bot' : 'live'}`;
        if (roundKeyRef.current !== expectedKey) {
          roundKeyRef.current = expectedKey;
          if (typeof syncedCountdown === 'number') {
            countdownEndRef.current = syncedCountdown + 3000;
            matchActiveAtRef.current = syncedCountdown + 3000;
          }
          initMatchRef.current();
        }
      },
      onRemoteShot: (s) => {
        bulletsRef.current.push({
          ...s,
          expiresAtMs: (s.createdAtMs || Date.now()) + 2400,
        });
      },
      onRemotePowerUpClaimed: (puId) => {
        const picked = engine.powerUps.find((p) => p.id === puId);
        if (picked) {
          spawnExplosion(picked.x, picked.y, '#38BDF8', 8);
        }
      },
      onBotHitReported: (hitKey, dmg) => {
        if (!isBotSimOwner || seenBotHitsRef.current.has(hitKey)) return;
        seenBotHitsRef.current.add(hitKey);
        const [botId] = hitKey.split('__');
        const bot = engine.botsByKey[botId];
        if (bot && bot.isAlive) {
          bot.hp = Math.max(0, bot.hp - dmg);
          if (bot.hp <= 0) {
            bot.isAlive = false;
            spawnExplosion(bot.x, bot.y, '#F97316', 18);
          }
        }
      },
      onMatchEnd: (winnerId, winnerName, claimedBy) => {
        if (awardedRef.current || isWaitingSpectator || claimedBy[myPlayerKey]) return;
        awardedRef.current = true;
        const isEnemyWin = winnerId === 'ai_bots' || winnerId === 'enemy_squadron';
        const didWin = Boolean(winnerId && !isEnemyWin);
        if (didWin) soundFx.playWin();
        onMatchFinish(
          didWin ? 'win' : 'loss',
          didWin
            ? `${winnerName || 'Squadron'} captured North Base Flag`
            : 'Squadron defeated in battle',
          didWin ? 60 : 15
        );
      },
      onSyncStatsChange: (stats) => {
        onLiveSyncStatusChange?.(stats);
      },
    },
  });

  // Forward fast WebSocket/BroadcastChannel sync deltas into engine
  useEffect(() => {
    if (syncedState && isMultiplayer) {
      engine.mergeExternalFastSync(syncedState);
    }
  }, [syncedState, isMultiplayer, engine]);

  const propsRef = useRef({
    gameMode,
    aiDifficulty,
    currentRoom,
    activePlayerId,
    activePlayerName,
    myPlayerKey,
    isWaitingSpectator,
    isMultiplayer,
    isBotSimOwner,
    isBotFilledRandom,
    onMatchFinish,
  });
  propsRef.current = {
    gameMode,
    aiDifficulty,
    currentRoom,
    activePlayerId,
    activePlayerName,
    myPlayerKey,
    isWaitingSpectator,
    isMultiplayer,
    isBotSimOwner,
    isBotFilledRandom,
    onMatchFinish,
  };

  const isSolidTileForTank = useCallback(
    (r: number, c: number): boolean => {
      if (r < 0 || r >= ROWS || c < 0 || c >= COLS) return true;
      const t = BASE_GRID[r][c];
      if (t === 'S' || t === 'W') return true;
      if (t === 'B' && !engine.brokenTiles[`${r}_${c}`]) return true;
      return false;
    },
    [engine]
  );

  const isTileBush = useCallback((x: number, y: number): boolean => {
    const c = Math.floor(x / TILE);
    const r = Math.floor(y / TILE);
    if (r < 0 || r >= ROWS || c < 0 || c >= COLS) return false;
    return BASE_GRID[r][c] === 'C';
  }, []);

  const tankCollidesMap = useCallback(
    (x: number, y: number, radius = TANK_RADIUS): boolean => {
      if (
        x - radius < 4 ||
        x + radius > ARENA_W - 4 ||
        y - radius < 4 ||
        y + radius > ARENA_H - 4
      ) {
        return true;
      }
      const cMin = Math.floor((x - radius) / TILE);
      const cMax = Math.floor((x + radius) / TILE);
      const rMin = Math.floor((y - radius) / TILE);
      const rMax = Math.floor((y + radius) / TILE);
      for (let r = rMin; r <= rMax; r++) {
        for (let c = cMin; c <= cMax; c++) {
          if (isSolidTileForTank(r, c)) return true;
        }
      }
      return false;
    },
    [isSolidTileForTank]
  );

  const initLocalMatch = useCallback(() => {
    const {
      currentRoom: room,
      activePlayerId: pid,
      activePlayerName: pname,
      myPlayerKey: pKey,
      isMultiplayer: mp,
      isBotFilledRandom: botRandom,
      aiDifficulty: diff,
      isWaitingSpectator: spectator,
    } = propsRef.current;

    const nowMs = Date.now();
    const roomTankState = room?.tankBattle || room?.tankMatch;
    const roundId = String(
      roomTankState?.roundStartId || room?.gameState?._startId || `local_${nowMs}`
    );

    engine.resetWorldForRound(
      roundId,
      typeof roomTankState?.countdownStartedAt === 'number'
        ? roomTankState.countdownStartedAt
        : nowMs
    );

    bulletsRef.current = [];
    particlesRef.current = [];
    localCooldownUntilRef.current = 0;
    seenBotHitsRef.current.clear();
    awardedRef.current = false;
    blurredOnActiveRef.current = false;

    const syncedCountdownBase =
      typeof roomTankState?.countdownStartedAt === 'number' &&
      Math.abs(nowMs - roomTankState.countdownStartedAt) < 15000
        ? roomTankState.countdownStartedAt
        : nowMs;

    countdownEndRef.current = syncedCountdownBase + 3000;
    matchActiveAtRef.current = syncedCountdownBase + 3000;
    lastPowerUpSpawnAtRef.current = syncedCountdownBase + 3000;

    // Guaranteed side-by-side open South Base spawns: P1 on left (720), P2 on right (880)
    let spawnX = 800;
    let spawnY = 1090;
    const seatIdx = pKey === 'P2' ? 1 : 0;
    if (mp) {
      spawnX = seatIdx === 0 ? 720 : 880;
      spawnY = 1090;
    }
    if (tankCollidesMap(spawnX, spawnY)) {
      spawnX = 800;
      spawnY = 1090;
    }

    const myColor = PLAYER_COLORS[seatIdx % PLAYER_COLORS.length];
    const spawnShieldUntil = matchActiveAtRef.current + 3000;

    engine.setLocalPlayerState({
      playerKey: pKey,
      uid: pid,
      name: pname || 'Commander',
      color: myColor,
      team: 'south',
      x: spawnX,
      y: spawnY,
      vx: 0,
      vy: 0,
      angle: -Math.PI / 2,
      turretAngle: -Math.PI / 2,
      hp: 100,
      maxHp: 100,
      isAlive: !spectator,
      kills: 0,
      spawnProtectionUntil: spawnShieldUntil,
      updatedAt: nowMs,
    });

    // Clear existing bots cleanly and populate 4 AI Bots across North lanes immediately
    Object.keys(engine.botsByKey).forEach((k) => {
      delete engine.botsByKey[k];
    });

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
        engine.botsByKey[bid] = {
          id: bid,
          name: `Iron Sentinel ${i + 1}`,
          isBot: true,
          team: 'north',
          laneIndex: sp.lane,
          x: sp.x,
          y: sp.y,
          renderX: sp.x,
          renderY: sp.y,
          renderAngle: Math.PI / 2,
          targetX: sp.x,
          targetY: sp.y,
          targetAngle: Math.PI / 2,
          vx: 0,
          vy: 0,
          angle: Math.PI / 2,
          turretAngle: Math.PI / 2,
          hp: botHp,
          maxHp: botHp,
          isAlive: true,
          kills: 0,
          cooldownUntil: matchActiveAtRef.current + 1200 + i * 350,
          patrolCenterX: sp.zx,
          patrolCenterY: sp.zy,
          aiGoalX: sp.zx,
          aiGoalY: sp.zy,
          aiRetargetAt: matchActiveAtRef.current + 1200 + i * 250,
          updatedAt: nowMs,
        };
      }
      engine.powerUps = [];
    } else {
      if (botRandom) {
        engine.botsByKey['ai_ally_1'] = {
          id: 'ai_ally_1',
          name: 'Ally Wingman',
          isBot: true,
          team: 'south',
          x: 600,
          y: 1090,
          renderX: 600,
          renderY: 1090,
          renderAngle: -Math.PI / 2,
          targetX: 600,
          targetY: 1090,
          targetAngle: -Math.PI / 2,
          vx: 0,
          vy: 0,
          angle: -Math.PI / 2,
          turretAngle: -Math.PI / 2,
          hp: 100,
          maxHp: 100,
          isAlive: true,
          kills: 0,
          cooldownUntil: matchActiveAtRef.current + 1000,
          patrolCenterX: 760,
          patrolCenterY: 620,
          aiGoalX: 760,
          aiGoalY: 620,
          aiRetargetAt: matchActiveAtRef.current + 1400,
          updatedAt: nowMs,
        };
      }
      const defaultBots = buildDefaultTankBotsMap(nowMs);
      Object.values(defaultBots).forEach((b, idx) => {
        engine.botsByKey[b.id] = {
          id: b.id,
          name: b.name,
          isBot: true,
          team: b.team,
          laneIndex: b.laneIndex ?? idx % 4,
          x: b.x,
          y: b.y,
          renderX: b.x,
          renderY: b.y,
          renderAngle: b.angle,
          targetX: b.x,
          targetY: b.y,
          targetAngle: b.angle,
          vx: 0,
          vy: 0,
          angle: b.angle,
          turretAngle: b.angle,
          hp: b.hp,
          maxHp: b.maxHp,
          isAlive: true,
          kills: 0,
          cooldownUntil: matchActiveAtRef.current + 1300 + idx * 340,
          patrolCenterX: b.x,
          patrolCenterY: 440,
          aiGoalX: b.x,
          aiGoalY: 440,
          aiRetargetAt: matchActiveAtRef.current + 1400 + idx * 260,
          updatedAt: nowMs,
        };
      });
      engine.powerUps = [];
    }

    const initViewW = viewportRef.current.w || 800;
    const initViewH = viewportRef.current.h || 460;
    cameraRef.current = {
      x: clamp(spawnX - initViewW / 2, 0, Math.max(0, ARENA_W - initViewW)),
      y: clamp(spawnY - initViewH / 2, 0, Math.max(0, ARENA_H - initViewH)),
    };

    // Blur any previously focused button so WASD & Space work immediately without clicking canvas
    if (document.activeElement instanceof HTMLElement && document.activeElement !== document.body) {
      document.activeElement.blur();
    }

    const stats = engine.getLiveSyncStats();
    onLiveSyncStatusChange?.(stats);

    setHudState({
      hp: 100,
      maxHp: 100,
      alive: !spectator,
      enemiesLeft: Object.values(engine.botsByKey).filter((b) => b.isAlive && b.team === 'north').length || 4,
      kills: 0,
      flagUnlocked: false,
      spawnShieldSec: 3,
      shieldSec: 0,
      rapidSec: 0,
      speedSec: 0,
      inBush: false,
      countdownLabel: '3',
      winnerId: null,
      winnerName: null,
      finished: false,
      didWin: false,
      activeTanks: stats.activeTanks,
      expectedTanks: stats.expectedTanks,
    });

    if (mp && !spectator) {
      engine.broadcastLocalPlayerTick(true);
    }
  }, [engine, onLiveSyncStatusChange, tankCollidesMap]);

  initMatchRef.current = initLocalMatch;

  // Initialize / re-initialize when room or roundStartId changes
  useEffect(() => {
    const rawStartId =
      currentRoom?.tankBattle?.roundStartId ||
      currentRoom?.tankMatch?.roundStartId ||
      currentRoom?.gameState?._startId ||
      'local';
    const startKey = `${currentRoom?.roomCode || 'ai'}_${rawStartId}_${gameMode}_${aiDifficulty}_${isBotFilledRandom ? 'bot' : 'live'}`;
    if (roundKeyRef.current !== startKey) {
      roundKeyRef.current = startKey;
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

  const fireLocalShot = useCallback(() => {
    const tank = engine.getLocalPlayer();
    const now = Date.now();
    if (
      !tank ||
      !tank.isAlive ||
      now < countdownEndRef.current ||
      engine.finished ||
      propsRef.current.isWaitingSpectator
    ) {
      return;
    }
    if (now < localCooldownUntilRef.current) return;
    const isRapid = Boolean(tank.rapidUntil && now < tank.rapidUntil);
    localCooldownUntilRef.current = now + (isRapid ? RAPID_COOLDOWN_MS : BASE_COOLDOWN_MS);

    const ang = tank.turretAngle ?? tank.angle;
    const muzzleDist = TANK_RADIUS + 8;
    const shotId = `sh_${propsRef.current.myPlayerKey}_${now}_${Math.random().toString(36).slice(2, 6)}`;
    const shotObj: TankSyncedShot = {
      id: shotId,
      ownerId: propsRef.current.myPlayerKey,
      ownerUid: tank.uid || propsRef.current.activePlayerId,
      team: tank.team,
      x: Math.round(tank.x + Math.cos(ang) * muzzleDist),
      y: Math.round(tank.y + Math.sin(ang) * muzzleDist),
      vx: Math.round(Math.cos(ang) * BULLET_SPEED),
      vy: Math.round(Math.sin(ang) * BULLET_SPEED),
      createdAtMs: now,
    };

    bulletsRef.current.push({
      ...shotObj,
      expiresAtMs: now + 2400,
    });
    soundFx.playDice();
    engine.broadcastShot(shotObj);
  }, [engine]);

  // Guaranteed immediate keyboard bindings (capture phase so focused buttons never swallow Space)
  useEffect(() => {
    const isTypingTarget = (el: EventTarget | null) => {
      const node = el as HTMLElement | null;
      const tag = node?.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(node?.isContentEditable);
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target)) return;
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space'].includes(e.code)) {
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

    window.addEventListener('keydown', handleKeyDown, { capture: true, passive: false });
    window.addEventListener('keyup', handleKeyUp, { capture: true });
    window.addEventListener('blur', handleBlur);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, { capture: true });
      window.removeEventListener('keyup', handleKeyUp, { capture: true });
      window.removeEventListener('blur', handleBlur);
    };
  }, []);

  // Main 60fps requestAnimationFrame Simulation & Symmetric Canvas/Minimap Loop
  useEffect(() => {
    let rafId = 0;
    let lastTs = performance.now();
    let hudTick = 0;

    const moveTankWithCollision = (
      entity: { x: number; y: number },
      dx: number,
      dy: number
    ) => {
      if (dx !== 0) {
        const nextX = entity.x + dx;
        if (!tankCollidesMap(nextX, entity.y)) {
          entity.x = nextX;
        }
      }
      if (dy !== 0) {
        const nextY = entity.y + dy;
        if (!tankCollidesMap(entity.x, nextY)) {
          entity.y = nextY;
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
        if (tile === 'B' && !engine.brokenTiles[`${r}_${c}`] && !allowBricks) return false;
      }
      return true;
    };

    const stepSimulation = (dt: number) => {
      const now = Date.now();
      const {
        isMultiplayer: mp,
        isBotSimOwner: botAuthority,
        myPlayerKey: pKey,
        isWaitingSpectator: spectator,
        aiDifficulty: diff,
      } = propsRef.current;

      const myTank = playersByKey.current[pKey];
      if (!myTank) return;

      const isCountingDown = now < countdownEndRef.current;
      const elapsedActiveMs = now - matchActiveAtRef.current;

      if (!isCountingDown && !blurredOnActiveRef.current) {
        blurredOnActiveRef.current = true;
        if (document.activeElement instanceof HTMLButtonElement) {
          document.activeElement.blur();
        }
      }

      // 1. Local Player Input & Movement (exact local pose stored directly into playersByKey.current[myPlayerKey])
      let moveX = joyVecRef.current.x;
      let moveY = joyVecRef.current.y;
      const keys = keysRef.current;
      if (keys.has('KeyW') || keys.has('ArrowUp')) moveY -= 1;
      if (keys.has('KeyS') || keys.has('ArrowDown')) moveY += 1;
      if (keys.has('KeyA') || keys.has('ArrowLeft')) moveX -= 1;
      if (keys.has('KeyD') || keys.has('ArrowRight')) moveX += 1;

      const mag = Math.hypot(moveX, moveY);
      if (!isCountingDown && myTank.isAlive && !engine.finished && !spectator && mag > 0.08) {
        const nx = moveX / Math.max(1, mag);
        const ny = moveY / Math.max(1, mag);
        const speedBoost = myTank.speedUntil && now < myTank.speedUntil ? 1.45 : 1;
        const spd = TANK_SPEED * speedBoost;
        myTank.vx = nx * spd;
        myTank.vy = ny * spd;
        const targetAng = Math.atan2(ny, nx);
        myTank.angle += angleDiff(myTank.angle, targetAng) * Math.min(1, dt * 14);
        myTank.turretAngle = myTank.angle;
        moveTankWithCollision(myTank, myTank.vx * dt, myTank.vy * dt);
      } else {
        myTank.vx = 0;
        myTank.vy = 0;
      }
      myTank.renderX = myTank.x;
      myTank.renderY = myTank.y;
      myTank.renderAngle = myTank.turretAngle ?? myTank.angle;
      myTank.updatedAt = now;

      // 60fps WebRTC DataChannel MOVE stream
      if (mp && !spectator) {
        engine.broadcastDataChannelMoveFrame();
      }

      if (!isCountingDown && fireHeldRef.current) {
        fireLocalShot();
      }

      // 2. Smooth 60fps interpolation (lerp factor 0.35) for ALL remote players in playersByKey.current
      const allPlayers = Object.values(playersByKey.current);
      for (const p of allPlayers) {
        if (p.playerKey === pKey || !p.isAlive) continue;
        p.renderX = lerp(p.renderX, p.targetX, 0.35);
        p.renderY = lerp(p.renderY, p.targetY, 0.35);
        p.renderAngle = p.renderAngle + angleDiff(p.renderAngle, p.targetAngle) * 0.35;
      }

      // 3. AI Bots: Simulate on botAuthority (Solo or Seat 0) and interpolate symmetrically on both screens
      const allBots = Object.values(botsByKey.current);
      if (!isCountingDown && !engine.finished && botAuthority) {
        const activeHumans = allPlayers.filter(
          (p) =>
            p.isAlive &&
            p.updatedAt > now - ACTIVE_PLAYER_WINDOW_MS &&
            p.y <= 960 &&
            !(p.spawnProtectionUntil && now < p.spawnProtectionUntil)
        );

        const maxHumanAttackers = diff === 'easy' ? 1 : 2;
        const candidates: Array<{ botId: string; humanKey: string; dist: number }> = [];
        for (const bot of allBots) {
          if (!bot.isAlive || bot.team !== 'north') continue;
          let minD = Infinity;
          let closestKey = '';
          for (const h of activeHumans) {
            const d = Math.hypot(h.x - bot.x, h.y - bot.y);
            if (d <= BOT_DETECT_RADIUS && (!isTileBush(h.x, h.y) || d < 140) && d < minD) {
              minD = d;
              closestKey = h.playerKey;
            }
          }
          if (minD <= BOT_DETECT_RADIUS && closestKey) {
            candidates.push({ botId: bot.id, humanKey: closestKey, dist: minD });
          }
        }
        candidates.sort((a, b) => a.dist - b.dist);
        const botTargetOverrides = new Map<string, string>();
        const targetedHumanCounts = new Map<string, number>();
        for (const cand of candidates) {
          if (botTargetOverrides.size >= maxHumanAttackers) break;
          // Prefer humans that aren't already targeted by another attacking bot when multiple humans are alive
          let pickedHuman = cand.humanKey;
          if (activeHumans.length > 1 && (targetedHumanCounts.get(pickedHuman) || 0) >= 1) {
            const altHuman = activeHumans
              .filter((h) => (targetedHumanCounts.get(h.playerKey) || 0) === 0)
              .sort((a, b) => {
                const bot = botsByKey.current[cand.botId];
                if (!bot) return 0;
                return Math.hypot(a.x - bot.x, a.y - bot.y) - Math.hypot(b.x - bot.x, b.y - bot.y);
              })[0];
            if (altHuman) {
              const bot = botsByKey.current[cand.botId];
              const altDist = bot ? Math.hypot(altHuman.x - bot.x, altHuman.y - bot.y) : Infinity;
              if (altDist <= BOT_DETECT_RADIUS * 1.15) {
                pickedHuman = altHuman.playerKey;
              }
            }
          }
          botTargetOverrides.set(cand.botId, pickedHuman);
          targetedHumanCounts.set(pickedHuman, (targetedHumanCounts.get(pickedHuman) || 0) + 1);
        }

        const spawnedBotShots: TankSyncedShot[] = [];
        for (const bot of allBots) {
          if (!bot.isAlive) continue;
          const laneMatch = bot.id.match(/(\d+)$/);
          const fallbackLane = laneMatch ? (Number(laneMatch[1]) - 1) % 4 : 0;
          const laneIdx = clamp(typeof bot.laneIndex === 'number' ? bot.laneIndex : fallbackLane, 0, 3);
          const [laneMinX, laneMaxX] = LANE_BOUNDS[laneIdx];

          const targets: Array<{ x: number; y: number }> = [];
          if (bot.team === 'north') {
            const assignedHumanKey = botTargetOverrides.get(bot.id);
            if (assignedHumanKey) {
              const preferred = activeHumans.find((h) => h.playerKey === assignedHumanKey);
              if (preferred) {
                targets.push({ x: preferred.x, y: preferred.y });
              }
              for (const h of activeHumans) {
                if (h.playerKey === assignedHumanKey) continue;
                const d = Math.hypot(h.x - bot.x, h.y - bot.y);
                if (d <= BOT_DETECT_RADIUS && (!isTileBush(h.x, h.y) || d < 140)) {
                  targets.push({ x: h.x, y: h.y });
                }
              }
            }
            for (const other of allBots) {
              if (
                other.isAlive &&
                other.team === 'south' &&
                Math.hypot(other.x - bot.x, other.y - bot.y) <= BOT_DETECT_RADIUS
              ) {
                targets.push({ x: other.x, y: other.y });
              }
            }
          } else {
            for (const other of allBots) {
              if (
                other.isAlive &&
                other.team === 'north' &&
                Math.hypot(other.x - bot.x, other.y - bot.y) <= BOT_DETECT_RADIUS + 120
              ) {
                targets.push({ x: other.x, y: other.y });
              }
            }
          }

          let nearestTarget: { x: number; y: number } | null = null;
          let nearestDist = Infinity;
          for (const t of targets) {
            const d = Math.hypot(t.x - bot.x, t.y - bot.y);
            if (d < nearestDist) {
              nearestDist = d;
              nearestTarget = t;
            }
          }

          if (!bot.aiRetargetAt || now > bot.aiRetargetAt) {
            bot.aiRetargetAt = now + 1800 + Math.random() * 1400;
            if (nearestTarget && nearestDist <= BOT_DETECT_RADIUS) {
              if (bot.team === 'north') {
                bot.aiGoalX = clamp(nearestTarget.x, laneMinX - 80, laneMaxX + 80);
                bot.aiGoalY = clamp(nearestTarget.y, 120, NORTH_BOT_MAX_Y - 20);
              } else {
                bot.aiGoalX = nearestTarget.x;
                bot.aiGoalY = nearestTarget.y;
              }
            } else {
              const laneCenterX = (laneMinX + laneMaxX) / 2;
              const zoneX = bot.team === 'north' ? laneCenterX : bot.patrolCenterX ?? 800;
              if (bot.team === 'north') {
                const crossBridgeSweep = (laneIdx === 1 || laneIdx === 2) && Math.random() < 0.45;
                if (crossBridgeSweep) {
                  bot.aiGoalX = clamp(800 + (Math.random() - 0.5) * 180, 695, 905);
                  bot.aiGoalY =
                    bot.y < RIVER_TOP_Y
                      ? clamp(720 + Math.random() * 130, 690, NORTH_BOT_MAX_Y - 30)
                      : clamp(320 + Math.random() * 140, 180, RIVER_TOP_Y - 40);
                } else {
                  const zoneY = bot.patrolCenterY ?? 430;
                  bot.aiGoalX = clamp(zoneX + (Math.random() - 0.5) * 220, laneMinX, laneMaxX);
                  bot.aiGoalY = clamp(zoneY + (Math.random() - 0.5) * 220, 140, RIVER_TOP_Y - 35);
                }
              } else {
                const zoneY = bot.patrolCenterY ?? 620;
                bot.aiGoalX = clamp(zoneX + (Math.random() - 0.5) * 260, 100, ARENA_W - 100);
                bot.aiGoalY = clamp(zoneY + (Math.random() - 0.5) * 220, 140, ARENA_H - 180);
              }
            }
          }

          const gx = bot.aiGoalX ?? (laneMinX + laneMaxX) / 2;
          const gy =
            bot.team === 'north'
              ? clamp(bot.aiGoalY ?? 430, 120, NORTH_BOT_MAX_Y)
              : bot.aiGoalY ?? 600;

          // Navigate cleanly across the nearest tactical bridge when bot & goal are on opposite sides of the river
          let navX = gx;
          let navY = gy;
          const needSouthCross = bot.y < RIVER_TOP_Y - 12 && gy > RIVER_BOTTOM_Y + 12;
          const needNorthCross = bot.y > RIVER_BOTTOM_Y + 12 && gy < RIVER_TOP_Y - 12;
          const insideRiverBand = bot.y >= RIVER_TOP_Y - 18 && bot.y <= RIVER_BOTTOM_Y + 18;
          if (needSouthCross || needNorthCross) {
            let chosenBridge: (typeof BRIDGE_CROSSINGS)[number] = BRIDGE_CROSSINGS[1];
            let bestBridgeScore = Infinity;
            for (const br of BRIDGE_CROSSINGS) {
              const sc = Math.abs(bot.x - br.cx) + Math.abs(gx - br.cx) * 0.4;
              if (sc < bestBridgeScore) {
                bestBridgeScore = sc;
                chosenBridge = br;
              }
            }
            if (bot.x < chosenBridge.minX + 18 || bot.x > chosenBridge.maxX - 18) {
              navX = chosenBridge.cx;
              navY = needSouthCross ? RIVER_TOP_Y - 36 : RIVER_BOTTOM_Y + 36;
            } else {
              navX = chosenBridge.cx;
              navY = BRIDGE_CENTER_Y;
            }
          } else if (insideRiverBand) {
            const onBridge = BRIDGE_CROSSINGS.find(
              (br) => bot.x >= br.minX - 6 && bot.x <= br.maxX + 6
            );
            if (onBridge) {
              navX = clamp(gx, onBridge.minX + 22, onBridge.maxX - 22);
              navY = gy > BRIDGE_CENTER_Y ? RIVER_BOTTOM_Y + 42 : RIVER_TOP_Y - 42;
            }
          }

          const baseAng =
            bot.team === 'north' && bot.y > NORTH_BOT_MAX_Y
              ? -Math.PI / 2
              : Math.atan2(navY - bot.y, navX - bot.x);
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
          bot.renderX = bot.x;
          bot.renderY = bot.y;
          bot.renderAngle = bot.turretAngle;
          bot.updatedAt = now;

          if (nearestTarget && now >= bot.cooldownUntil && nearestDist <= BOT_DETECT_RADIUS) {
            const aimAng = Math.atan2(nearestTarget.y - bot.y, nearestTarget.x - bot.x);
            if (hasLineOfSight(bot.x, bot.y, nearestTarget.x, nearestTarget.y, true)) {
              bot.turretAngle = aimAng;
              bot.renderAngle = aimAng;
              const shotDelay = diff === 'hard' ? 1200 : diff === 'easy' ? 1800 : 1400;
              bot.cooldownUntil = now + shotDelay + Math.random() * 250;
              const bShotId = `bsh_${bot.id}_${now}_${Math.random().toString(36).slice(2, 5)}`;
              const spd = bot.team === 'north' ? BOT_BULLET_SPEED : BULLET_SPEED;
              const dmg = bot.team === 'north' ? BOT_BULLET_DAMAGE : 20;
              const bShot: TankSyncedShot = {
                id: bShotId,
                ownerId: bot.id,
                team: bot.team,
                x: Math.round(bot.x + Math.cos(aimAng) * (TANK_RADIUS + 8)),
                y: Math.round(bot.y + Math.sin(aimAng) * (TANK_RADIUS + 8)),
                vx: Math.round(Math.cos(aimAng) * spd),
                vy: Math.round(Math.sin(aimAng) * spd),
                damage: dmg,
                createdAtMs: now,
              };
              bulletsRef.current.push({ ...bShot, expiresAtMs: now + 2400 });
              spawnedBotShots.push(bShot);
            }
          }
        }

        // Spawn Power-Ups periodically (shield / rapid / speed only)
        if (now - lastPowerUpSpawnAtRef.current > 9000 && engine.powerUps.length < 3) {
          lastPowerUpSpawnAtRef.current = now;
          const types: TankPowerUpType[] = ['shield', 'rapid', 'speed'];
          const spot =
            POWERUP_SPAWN_POINTS[Math.floor(Math.random() * POWERUP_SPAWN_POINTS.length)];
          const occupied = engine.powerUps.some(
            (p) => Math.hypot(p.x - spot.x, p.y - spot.y) < 40
          );
          if (!occupied) {
            engine.powerUps.push({
              id: `pu_${now}_${Math.random().toString(36).slice(2, 5)}`,
              type: types[Math.floor(Math.random() * types.length)],
              x: spot.x,
              y: spot.y,
            });
          }
        }

        if (mp) {
          engine.broadcastBotsState({
            botShots: spawnedBotShots,
            powerUps: engine.powerUps,
            flagUnlocked: engine.flagUnlocked,
          });
        }
      } else if (mp && !botAuthority) {
        // Smooth 0.35 lerp for synced AI bots
        for (const bot of allBots) {
          if (!bot.isAlive) continue;
          bot.renderX = lerp(bot.renderX, bot.targetX, 0.35);
          bot.renderY = lerp(bot.renderY, bot.targetY, 0.35);
          bot.renderAngle = bot.renderAngle + angleDiff(bot.renderAngle, bot.targetAngle) * 0.35;
        }
      }

      // 4. Local Tank Power-Up Pickups
      if (!isCountingDown && myTank.isAlive && !spectator) {
        const remaining: TankSyncedPowerUp[] = [];
        let pickedId: string | undefined;
        for (const pu of engine.powerUps) {
          if (Math.hypot(pu.x - myTank.x, pu.y - myTank.y) < TANK_RADIUS + 18) {
            pickedId = pu.id;
            if (pu.type === 'shield') myTank.shieldUntil = now + 8000;
            else if (pu.type === 'rapid') myTank.rapidUntil = now + 9000;
            else if (pu.type === 'speed') myTank.speedUntil = now + 9000;
            else if (pu.type === 'repair') myTank.hp = Math.min(myTank.maxHp, myTank.hp + 40);
            soundFx.playCapture();
            spawnExplosion(pu.x, pu.y, '#38BDF8', 10);
          } else {
            remaining.push(pu);
          }
        }
        engine.powerUps = remaining;
        if (pickedId) {
          engine.broadcastPowerUpClaim(pickedId);
          engine.broadcastLocalPlayerTick(true);
        }
      }

      // 5. Bullet Physics & Collisions
      const activeBullets: LocalBullet[] = [];
      for (const b of bulletsRef.current) {
        if (now > b.expiresAtMs) continue;
        b.x += b.vx * dt;
        b.y += b.vy * dt;

        if (b.x < 4 || b.x > ARENA_W - 4 || b.y < 4 || b.y > ARENA_H - 4) {
          spawnExplosion(b.x, b.y, '#CBD5E1', 5);
          continue;
        }

        const r = Math.floor(b.y / TILE);
        const c = Math.floor(b.x / TILE);
        if (r >= 0 && r < ROWS && c >= 0 && c < COLS) {
          const tile = BASE_GRID[r][c];
          if (tile === 'S') {
            spawnExplosion(b.x, b.y, '#94A3B8', 6);
            continue;
          }
          if (tile === 'B' && !engine.brokenTiles[`${r}_${c}`]) {
            const tileKey = `${r}_${c}`;
            engine.broadcastBrokenBrick(tileKey);
            spawnExplosion(c * TILE + TILE / 2, r * TILE + TILE / 2, '#EA580C', 12);
            continue;
          }
        }

        let hitSomething = false;
        const isOwnBullet = b.ownerId === pKey;
        const isFriendlyBullet = b.team === myTank.team;
        const hasSpawnShield = Boolean(
          myTank.spawnProtectionUntil && now < myTank.spawnProtectionUntil
        );

        // Hit Local Player Tank
        if (
          myTank.isAlive &&
          !isCountingDown &&
          now >= matchActiveAtRef.current &&
          !isOwnBullet &&
          !isFriendlyBullet &&
          Math.hypot(b.x - myTank.x, b.y - myTank.y) < TANK_RADIUS + BULLET_RADIUS
        ) {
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
              myTank.isAlive = false;
              spawnExplosion(myTank.x, myTank.y, '#F97316', 24);
            }
            engine.broadcastLocalPlayerTick(true);
          }
        }

        // Hit Bots
        if (!hitSomething) {
          for (const bot of allBots) {
            if (!bot.isAlive || b.ownerId === bot.id || b.team === bot.team) continue;
            const bx = botAuthority ? bot.x : bot.renderX;
            const by = botAuthority ? bot.y : bot.renderY;
            if (Math.hypot(b.x - bx, b.y - by) < TANK_RADIUS + BULLET_RADIUS) {
              hitSomething = true;
              spawnExplosion(b.x, b.y, '#F59E0B', 10);
              if (botAuthority) {
                bot.hp = Math.max(0, bot.hp - 25);
                if (bot.hp <= 0) {
                  bot.isAlive = false;
                  spawnExplosion(bot.x, bot.y, '#F97316', 20);
                  if (isOwnBullet) {
                    myTank.kills += 1;
                    soundFx.playCapture();
                  }
                }
                if (mp) {
                  engine.broadcastBotsState({
                    botShots: [],
                    powerUps: engine.powerUps,
                    flagUnlocked: engine.flagUnlocked,
                    force: true,
                  });
                }
              } else if (isOwnBullet) {
                const hitKey = `${bot.id}__${b.id}`;
                engine.broadcastBotHit(hitKey, 25);
                if (bot.hp <= 25) {
                  myTank.kills += 1;
                }
                soundFx.playCapture();
              }
              break;
            }
          }
        }

        // Spark when enemy bullet hits a remote teammate tank
        if (!hitSomething && mp) {
          for (const rp of allPlayers) {
            if (
              rp.playerKey === pKey ||
              !rp.isAlive ||
              rp.updatedAt <= now - ACTIVE_PLAYER_WINDOW_MS ||
              b.team === rp.team
            ) {
              continue;
            }
            if (Math.hypot(b.x - rp.renderX, b.y - rp.renderY) < TANK_RADIUS + BULLET_RADIUS) {
              hitSomething = true;
              spawnExplosion(b.x, b.y, '#FACC15', 10);
              break;
            }
          }
        }

        if (!hitSomething) {
          activeBullets.push(b);
        }
      }
      bulletsRef.current = activeBullets;

      // 6. Particles
      particlesRef.current = particlesRef.current.filter((p) => {
        p.life += dt;
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        return p.life < p.maxLife;
      });

      // 7. Win/Loss & Flag Capture Check
      const aliveEnemyBots = allBots.filter((b) => b.isAlive && b.hp > 0 && b.team === 'north').length;
      const activeLivePlayers = allPlayers.filter(
        (p) => (p.playerKey === pKey || p.updatedAt > now - ACTIVE_PLAYER_WINDOW_MS) && p.isAlive && p.hp > 0
      );

      if (!isCountingDown && elapsedActiveMs >= 3000) {
        if (aliveEnemyBots === 0 && activeLivePlayers.length > 0 && !engine.flagUnlocked) {
          engine.flagUnlocked = true;
          soundFx.playWin();
          if (mp && botAuthority) {
            engine.broadcastBotsState({
              botShots: [],
              powerUps: engine.powerUps,
              flagUnlocked: true,
              force: true,
            });
          }
        }

        // Capture North Base Flag
        if (
          !engine.finished &&
          engine.flagUnlocked &&
          myTank.isAlive &&
          !spectator &&
          Math.hypot(myTank.x - FLAG_POS.x, myTank.y - FLAG_POS.y) <= FLAG_POS.radius
        ) {
          soundFx.playWin();
          spawnExplosion(FLAG_POS.x, FLAG_POS.y, '#10B981', 30);
          const canClaim = !awardedRef.current && !engine.matchRewardClaimedBy[pKey];
          if (canClaim) {
            awardedRef.current = true;
            engine.broadcastMatchEnd(myTank.uid || pKey, myTank.name, true);
            propsRef.current.onMatchFinish(
              'win',
              `Captured North Base Flag (${myTank.kills} kills)`,
              mp ? 60 : 45
            );
          } else {
            engine.broadcastMatchEnd(myTank.uid || pKey, myTank.name, false);
          }
        }

        // Defeat if all live players reach 0 HP
        if (!engine.finished && activeLivePlayers.length === 0 && !spectator) {
          const canClaim = !awardedRef.current && !engine.matchRewardClaimedBy[pKey];
          engine.broadcastMatchEnd('ai_bots', 'Enemy Armor Squadron', canClaim);
          if (canClaim) {
            awardedRef.current = true;
            propsRef.current.onMatchFinish(
              'loss',
              `Destroyed in battle (${myTank.kills} kills)`,
              10
            );
          }
        }
      }

      // 8. Smooth Camera Follow dynamically fitted to viewport over 1600x1200 arena
      let camFocusX = myTank.x;
      let camFocusY = myTank.y;
      if (!myTank.isAlive) {
        const aliveTeammate = allPlayers.find(
          (p) => p.playerKey !== pKey && p.isAlive && p.updatedAt > now - ACTIVE_PLAYER_WINDOW_MS
        );
        if (aliveTeammate) {
          camFocusX = aliveTeammate.renderX;
          camFocusY = aliveTeammate.renderY;
        }
      }
      const camViewW = viewportRef.current.w || 800;
      const camViewH = viewportRef.current.h || 460;
      const targetCamX = clamp(camFocusX - camViewW / 2, 0, Math.max(0, ARENA_W - camViewW));
      const targetCamY = clamp(camFocusY - camViewH / 2, 0, Math.max(0, ARENA_H - camViewH));
      cameraRef.current.x += (targetCamX - cameraRef.current.x) * Math.min(1, dt * 8);
      cameraRef.current.y += (targetCamY - cameraRef.current.y) * Math.min(1, dt * 8);

      // 9. HUD React State (~10Hz)
      if (now - hudTick > 95) {
        hudTick = now;
        let countdownLabel: string | null = null;
        const msUntilStart = countdownEndRef.current - now;
        if (msUntilStart > 2000) countdownLabel = '3';
        else if (msUntilStart > 1000) countdownLabel = '2';
        else if (msUntilStart > 0) countdownLabel = '1';
        else if (elapsedActiveMs >= 0 && elapsedActiveMs < 850) countdownLabel = 'FIGHT!';

        const syncStats = engine.getLiveSyncStats();
        const isEnemyWin =
          engine.winnerId === 'ai_bots' || engine.winnerId === 'enemy_squadron';

        setHudState({
          hp: myTank.hp,
          maxHp: myTank.maxHp,
          alive: myTank.isAlive,
          enemiesLeft: aliveEnemyBots,
          kills: myTank.kills,
          flagUnlocked: engine.flagUnlocked,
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
          countdownLabel,
          winnerId: engine.winnerId,
          winnerName: engine.winnerName,
          finished: engine.finished,
          didWin: Boolean(engine.winnerId && !isEnemyWin),
          activeTanks: syncStats.activeTanks,
          expectedTanks: syncStats.expectedTanks,
        });
      }
    };

    const drawTankSprite = (
      ctx: CanvasRenderingContext2D,
      opts: {
        x: number;
        y: number;
        angle: number;
        name: string;
        hp: number;
        maxHp: number;
        primaryColor: string;
        accentColor: string;
        isConcealed: boolean;
        spawnProtectionUntil?: number;
        shieldUntil?: number;
      },
      now: number
    ) => {
      ctx.save();
      ctx.translate(opts.x, opts.y);
      if (opts.isConcealed) {
        ctx.globalAlpha = 0.48;
      }

      const hasSpawnShield = Boolean(
        opts.spawnProtectionUntil && now < opts.spawnProtectionUntil
      );
      const hasPowerShield = Boolean(opts.shieldUntil && now < opts.shieldUntil);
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
      ctx.rotate(opts.angle);
      // Tracks
      ctx.fillStyle = '#1E293B';
      ctx.fillRect(-16, -15, 32, 6);
      ctx.fillRect(-16, 9, 32, 6);
      ctx.strokeStyle = '#475569';
      ctx.lineWidth = 1;
      ctx.strokeRect(-16, -15, 32, 6);
      ctx.strokeRect(-16, 9, 32, 6);

      // Hull
      ctx.fillStyle = opts.primaryColor;
      ctx.strokeStyle = opts.accentColor;
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.roundRect(-14, -10, 28, 20, 4);
      ctx.fill();
      ctx.stroke();

      // Rotating Cannon Barrel
      ctx.fillStyle = '#E2E8F0';
      ctx.fillRect(2, -3, 21, 6);
      ctx.fillStyle = '#94A3B8';
      ctx.fillRect(19, -4, 4, 8);

      // Turret Cupola
      ctx.fillStyle = opts.accentColor;
      ctx.beginPath();
      ctx.arc(0, 0, 8, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      // Floating HP Bar & Name Tag
      ctx.globalAlpha = 1;
      const barW = 34;
      const hpRatio = clamp(opts.hp / Math.max(1, opts.maxHp), 0, 1);
      ctx.fillStyle = 'rgba(15, 23, 42, 0.8)';
      ctx.fillRect(-barW / 2, -28, barW, 5);
      ctx.fillStyle = hpRatio > 0.5 ? '#10B981' : hpRatio > 0.25 ? '#F59E0B' : '#EF4444';
      ctx.fillRect(-barW / 2, -28, barW * hpRatio, 5);

      ctx.font = 'bold 10px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillStyle = '#F8FAFC';
      ctx.fillText((opts.name || 'Tank').split(' ')[0], 0, -32);

      ctx.restore();
    };

    const renderArena = () => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const viewW = Math.max(320, Math.round(canvas.clientWidth || 800));
      const viewH = Math.max(320, Math.round(canvas.clientHeight || 460));
      viewportRef.current = { w: viewW, h: viewH };
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const targetPixelW = Math.round(viewW * dpr);
      const targetPixelH = Math.round(viewH * dpr);
      if (canvas.width !== targetPixelW || canvas.height !== targetPixelH) {
        canvas.width = targetPixelW;
        canvas.height = targetPixelH;
      }

      const now = Date.now();
      const camX = cameraRef.current.x;
      const camY = cameraRef.current.y;
      const pKey = propsRef.current.myPlayerKey;
      const myTank = playersByKey.current[pKey];

      ctx.save();
      ctx.scale(dpr, dpr);

      ctx.fillStyle = '#0F172A';
      ctx.fillRect(0, 0, viewW, viewH);

      ctx.save();
      ctx.translate(-camX, -camY);

      const cStart = Math.max(0, Math.floor(camX / TILE));
      const cEnd = Math.min(COLS - 1, Math.ceil((camX + viewW) / TILE));
      const rStart = Math.max(0, Math.floor(camY / TILE));
      const rEnd = Math.min(ROWS - 1, Math.ceil((camY + viewH) / TILE));

      // Ground & Grid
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

      // South Base Landing Pad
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
      ctx.fillStyle = engine.flagUnlocked
        ? 'rgba(16, 185, 129, 0.22)'
        : 'rgba(239, 68, 68, 0.14)';
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = engine.flagUnlocked ? '#34D399' : '#F87171';
      ctx.setLineDash([8, 6]);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.strokeStyle = '#F8FAFC';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(FLAG_POS.x, FLAG_POS.y + 18);
      ctx.lineTo(FLAG_POS.x, FLAG_POS.y - 24);
      ctx.stroke();
      ctx.fillStyle = engine.flagUnlocked ? '#10B981' : '#EF4444';
      ctx.beginPath();
      ctx.moveTo(FLAG_POS.x + 1, FLAG_POS.y - 24);
      ctx.lineTo(FLAG_POS.x + 28, FLAG_POS.y - 14);
      ctx.lineTo(FLAG_POS.x + 1, FLAG_POS.y - 4);
      ctx.closePath();
      ctx.fill();

      ctx.font = 'bold 11px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillStyle = engine.flagUnlocked ? '#6EE7B7' : '#FCA5A5';
      ctx.fillText(
        engine.flagUnlocked ? '🔓 CAPTURE FLAG!' : '🔒 ELIMINATE ENEMIES',
        FLAG_POS.x,
        FLAG_POS.y + 38
      );
      ctx.restore();

      // Terrain Tiles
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
            ctx.fillStyle = '#78350F';
            ctx.fillRect(x, y, TILE, TILE);
            ctx.fillStyle = '#92400E';
            for (let p = 2; p < TILE; p += 10) {
              ctx.fillRect(x + 1, y + p, TILE - 2, 7);
            }
            // Center lane markings on the wide Center Bridge (cols 19-20 seam)
            if (c === 19 || c === 20) {
              ctx.fillStyle = 'rgba(251, 191, 36, 0.45)';
              ctx.fillRect(c === 19 ? x + TILE - 2 : x, y + 6, 2, 12);
              ctx.fillRect(c === 19 ? x + TILE - 2 : x, y + 24, 2, 12);
            }
            // Outer bridge guard rails only on outermost bridge columns
            ctx.fillStyle = '#F59E0B';
            if (c === 5 || c === 17 || c === 32) {
              ctx.fillRect(x, y, 4, TILE);
            }
            if (c === 7 || c === 22 || c === 34) {
              ctx.fillRect(x + TILE - 4, y, 4, TILE);
            }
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
          } else if (tile === 'B' && !engine.brokenTiles[`${r}_${c}`]) {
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

      // Power-Ups
      engine.powerUps.forEach((pu) => {
        const pulse = 1 + Math.sin(now * 0.006) * 0.1;
        ctx.save();
        ctx.translate(pu.x, pu.y);
        ctx.scale(pulse, pulse);
        ctx.fillStyle =
          pu.type === 'shield'
            ? '#06B6D4'
            : pu.type === 'rapid'
            ? '#F59E0B'
            : pu.type === 'speed'
            ? '#10B981'
            : '#F43F5E';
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

      // Symmetrically render ALL AI Bots in botsByKey.current
      const shouldHideBotInBush = (bx: number, by: number) => {
        if (!isTileBush(bx, by) || !myTank || !myTank.isAlive) return false;
        return Math.hypot(bx - myTank.x, by - myTank.y) > 155;
      };
      const botsList: TankBotLiveEntry[] = Object.values(botsByKey.current);
      botsList.forEach((bot) => {
        if (!bot.isAlive || shouldHideBotInBush(bot.renderX, bot.renderY)) return;
        const isAlly = bot.team === 'south';
        drawTankSprite(
          ctx,
          {
            x: bot.renderX,
            y: bot.renderY,
            angle: bot.renderAngle,
            name: bot.name,
            hp: bot.hp,
            maxHp: bot.maxHp,
            primaryColor: isAlly ? '#10B981' : '#DC2626',
            accentColor: isAlly ? '#6EE7B7' : '#FCA5A5',
            isConcealed: false,
          },
          now
        );
      });

      // Unconditionally render BOTH P1 (Cyan) and P2 (Gold/Yellow) whenever active within 15s
      const activePlayersList: TankPlayerLiveEntry[] = Object.values(playersByKey.current).filter(
        (p) => (p.playerKey === pKey || p.updatedAt > now - ACTIVE_PLAYER_WINDOW_MS) && p.isAlive
      );
      activePlayersList.forEach((p) => {
        const isSelf = p.playerKey === pKey;
        const isP1 = p.role === 'P1' || p.playerKey === 'P1';
        const drawX = isSelf ? p.x : p.renderX;
        const drawY = isSelf ? p.y : p.renderY;
        const drawAngle = isSelf ? p.turretAngle ?? p.angle : p.renderAngle;
        const primaryColor = isP1 ? '#06B6D4' : '#F59E0B';
        const accentColor = isP1 ? '#A5F3FC' : '#FDE047';
        drawTankSprite(
          ctx,
          {
            x: drawX,
            y: drawY,
            angle: drawAngle,
            name: p.name,
            hp: p.hp,
            maxHp: p.maxHp,
            primaryColor,
            accentColor,
            isConcealed: isTileBush(drawX, drawY),
            spawnProtectionUntil: p.spawnProtectionUntil,
            shieldUntil: p.shieldUntil,
          },
          now
        );
      });

      // Bullets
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

      // Camouflage Bushes OVER tanks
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

      // Particles
      particlesRef.current.forEach((p) => {
        ctx.globalAlpha = clamp(1 - p.life / p.maxLife, 0, 1);
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
        ctx.fill();
      });
      ctx.globalAlpha = 1;

      ctx.restore(); // end camera translate
      ctx.restore(); // end dpr scale

      // Dedicated Top-Right Tactical Minimap Overlay (zero brick bleed-through)
      const mmCanvas = minimapRef.current;
      if (mmCanvas) {
        const mmCtx = mmCanvas.getContext('2d');
        if (mmCtx) {
          const mmW = mmCanvas.width;
          const mmH = mmCanvas.height;
          mmCtx.clearRect(0, 0, mmW, mmH);

          const sx = mmW / ARENA_W;
          const sy = mmH / ARENA_H;

          // River strip + 3 passable bridges (including wide Center Bridge)
          mmCtx.fillStyle = 'rgba(14, 165, 233, 0.48)';
          mmCtx.fillRect(0, 14 * TILE * sy, mmW, 2 * TILE * sy);
          mmCtx.fillStyle = '#D97706';
          BRIDGE_CROSSINGS.forEach((br) => {
            mmCtx.fillRect(br.minX * sx, 14 * TILE * sy, (br.maxX - br.minX) * sx, 2 * TILE * sy);
          });

          // South Base pad indicator
          mmCtx.fillStyle = 'rgba(59, 130, 246, 0.25)';
          mmCtx.fillRect(680 * sx, 1030 * sy, 240 * sx, 120 * sy);

          // North Flag dot
          mmCtx.fillStyle = engine.flagUnlocked ? '#10B981' : '#EF4444';
          mmCtx.beginPath();
          mmCtx.arc(FLAG_POS.x * sx, FLAG_POS.y * sy, 4.2, 0, Math.PI * 2);
          mmCtx.fill();

          // All 4 alive patrolling AI Enemy dots + Ally bot dot
          botsList.forEach((bot) => {
            if (!bot.isAlive) return;
            mmCtx.fillStyle = bot.team === 'south' ? '#34D399' : '#F87171';
            mmCtx.beginPath();
            mmCtx.arc(bot.renderX * sx, bot.renderY * sy, 3.1, 0, Math.PI * 2);
            mmCtx.fill();
          });

          // Both P1 (Cyan) & P2 (Gold/Yellow) Player Dots on Minimap
          activePlayersList.forEach((p) => {
            const isSelf = p.playerKey === pKey;
            const isP1 = p.role === 'P1' || p.playerKey === 'P1';
            const dotX = isSelf ? p.x : p.renderX;
            const dotY = isSelf ? p.y : p.renderY;
            mmCtx.fillStyle = isP1 ? '#06B6D4' : '#F59E0B';
            mmCtx.beginPath();
            mmCtx.arc(dotX * sx, dotY * sy, isSelf ? 4.3 : 3.9, 0, Math.PI * 2);
            mmCtx.fill();
            mmCtx.strokeStyle = isP1 ? '#FFFFFF' : '#FDE047';
            mmCtx.lineWidth = 1.2;
            mmCtx.stroke();
          });
        }
      }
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
      keysRef.current.clear();
      joyVecRef.current = { x: 0, y: 0 };
      fireHeldRef.current = false;
      joyPointerIdRef.current = null;
      firePointerIdRef.current = null;
    };
  }, [
    botsByKey,
    engine,
    fireLocalShot,
    isTileBush,
    playersByKey,
    spawnExplosion,
    tankCollidesMap,
  ]);

  // Virtual Joystick Pointer Handlers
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
      className="w-full max-w-4xl mx-auto space-y-2 select-none touch-none overscroll-none"
    >
      {/* Top Tactical HUD Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-2xl bg-slate-900 text-white border border-slate-700/80 shadow-sm">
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
            <span className="text-rose-400">Enemies: {hudState.enemiesLeft}</span>
            <span className="text-sky-400">Kills: {hudState.kills}</span>
          </div>

          {/* Live Sync Diagnostic Badge */}
          {isMultiplayer && (
            <span
              className={`px-2 py-0.5 rounded-lg text-[10px] font-extrabold flex items-center gap-1 border ${
                hudState.activeTanks >= hudState.expectedTanks
                  ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                  : 'bg-amber-500/15 border-amber-500/40 text-amber-300'
              }`}
            >
              <Wifi className="w-3 h-3" />
              Live Sync: {hudState.activeTanks}/{hudState.expectedTanks} Tanks Active (v3)
            </span>
          )}

          {/* Power-Up & Shield Timers */}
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
            <span>
              {hudState.flagUnlocked ? 'Flag Unlocked — Capture North Base!' : 'North Flag Locked'}
            </span>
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
      <div className="relative w-full h-[430px] max-h-[62vh] rounded-3xl overflow-hidden border-2 border-slate-800 bg-slate-950 shadow-2xl touch-none select-none">
        <canvas
          ref={canvasRef}
          onClick={() => fireLocalShot()}
          className="w-full h-full block cursor-crosshair touch-none select-none"
        />
        <canvas
          ref={minimapRef}
          width={144}
          height={108}
          className="pointer-events-none absolute top-2.5 right-2.5 w-[144px] h-[108px] bg-slate-950/85 backdrop-blur-sm border border-cyan-500/40 rounded-lg shadow-lg"
        />

        {/* Countdown Overlay */}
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

        {/* Spectator / Destroyed Banner */}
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

      {/* Virtual Joystick + Fire Control Bar */}
      <div className="flex items-center justify-between gap-4 px-3 py-2.5 rounded-2xl bg-slate-900/95 border border-slate-800 text-white">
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
            className="relative w-20 h-20 rounded-full bg-slate-800 border-2 border-slate-600 flex items-center justify-center touch-none select-none cursor-grab active:cursor-grabbing shrink-0"
            aria-label="Move Tank Joystick"
          >
            <div className="w-10 h-10 rounded-full border border-slate-700/80 pointer-events-none" />
            <div
              className={`absolute w-8 h-8 rounded-full shadow-md pointer-events-none transition-transform duration-75 ${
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
            </p>
          </div>
        </div>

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
          className="px-6 py-3 min-w-[112px] min-h-[54px] rounded-2xl bg-gradient-to-br from-rose-500 to-orange-600 hover:from-rose-400 hover:to-orange-500 active:scale-95 disabled:opacity-40 text-white font-black text-sm shadow-lg shadow-rose-900/40 flex items-center justify-center gap-2 touch-none select-none shrink-0"
        >
          <Crosshair className="w-5 h-5" />
          <span>FIRE</span>
        </button>
      </div>
    </div>
  );
};
