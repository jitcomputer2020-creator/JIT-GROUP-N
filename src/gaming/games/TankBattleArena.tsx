// @LOCKED-CORE: DO NOT MODIFY EXISTING LOGIC OR LAYOUT
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Tank Battle — Real-Time 2-Player Arena
 * - Responsive viewport fit (`calc(100dvh - 130px)`) with `object-contain` so NORTH BASE (P2),
 *   SOUTH BASE (P1), HUD, and mobile controls are 100% visible without scrolling on PC & mobile.
 * - Auto-focuses on match start so WASD / Arrow Keys / Space work immediately without clicking.
 * - Writes `liveTanks.{uid}` and `liveBulletsByUid.{uid}` every ~80ms to `game_rooms/{roomCode}`.
 * - Smoothly interpolates opponent tank & extrapolates opponent bullets at 60 FPS.
 * - Balanced AI Patrol Bots: max 2 bots total, evenly split (`ebot_1` -> P1, `ebot_2` -> P2).
 */

import React, { useEffect, useRef, useState } from 'react';
import { Crosshair, Flame, Shield, Zap, Gauge, Trophy } from 'lucide-react';
import { soundFx } from '../../utils/soundFx';
import {
  BOT_UID,
  GameRoomDoc,
  GamingActor,
  TankLiveBullet,
  TankLiveHitEvent,
  TankLiveState,
  TankPowerUpItem,
} from '../types';
import {
  createInitialTankPowerUps,
  createTankSpawn,
  syncTankLiveFrame,
} from '../roomService';

const ARENA_W = 1600;
const ARENA_H = 1200;
const TANK_RADIUS = 24;
const BULLET_SPEED = 560;
const HIT_DAMAGE = 20;
const SPAWN_SHIELD_MS = 2000;
const KILL_TARGET = 5;
const SYNC_INTERVAL_MS = 80;

interface EnemyBot {
  id: string;
  targetRole: 'P1' | 'P2';
  homeX: number;
  homeY: number;
  x: number;
  y: number;
  angle: number;
  hp: number;
  alive: boolean;
  respawnAt: number;
  lastShotAt: number;
}

interface WallRect {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  destructible: boolean;
}

const STATIC_WALLS: WallRect[] = [
  // Steel cover near bases (leaving clear North & South center lanes)
  { id: 's1', x: 520, y: 180, w: 90, h: 36, destructible: false },
  { id: 's2', x: 990, y: 180, w: 90, h: 36, destructible: false },
  { id: 's3', x: 520, y: 984, w: 90, h: 36, destructible: false },
  { id: 's4', x: 990, y: 984, w: 90, h: 36, destructible: false },
  // Destructible brick barricades around mid-arena & flanks
  { id: 'b1', x: 260, y: 340, w: 120, h: 42, destructible: true },
  { id: 'b2', x: 1220, y: 340, w: 120, h: 42, destructible: true },
  { id: 'b3', x: 260, y: 818, w: 120, h: 42, destructible: true },
  { id: 'b4', x: 1220, y: 818, w: 120, h: 42, destructible: true },
  { id: 'b5', x: 720, y: 420, w: 160, h: 38, destructible: true },
  { id: 'b6', x: 720, y: 742, w: 160, h: 38, destructible: true },
];

// Central river blocks tanks except across 3 wide bridges (West, Center, East)
const RIVER_SEGMENTS: Array<{ x: number; y: number; w: number; h: number }> = [
  { x: 0, y: 572, w: 200, h: 56 },
  { x: 360, y: 572, w: 340, h: 56 },
  { x: 900, y: 572, w: 340, h: 56 },
  { x: 1400, y: 572, w: 200, h: 56 },
];

// Max 2 balanced enemy bots total: 1 targets P1 (South), 1 targets P2 (North)
function createInitialEnemyBots(): EnemyBot[] {
  return [
    {
      id: 'ebot_1',
      targetRole: 'P1',
      homeX: 250,
      homeY: 940,
      x: 250,
      y: 940,
      angle: -Math.PI / 2,
      hp: 60,
      alive: true,
      respawnAt: 0,
      lastShotAt: 0,
    },
    {
      id: 'ebot_2',
      targetRole: 'P2',
      homeX: 1350,
      homeY: 260,
      x: 1350,
      y: 260,
      angle: Math.PI / 2,
      hp: 60,
      alive: true,
      respawnAt: 0,
      lastShotAt: 0,
    },
  ];
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function lerpAngle(a: number, b: number, t: number): number {
  let diff = ((b - a + Math.PI) % (Math.PI * 2)) - Math.PI;
  if (diff < -Math.PI) diff += Math.PI * 2;
  return a + diff * t;
}

function circleIntersectsRect(
  cx: number,
  cy: number,
  cr: number,
  rx: number,
  ry: number,
  rw: number,
  rh: number
): boolean {
  const nearestX = clamp(cx, rx, rx + rw);
  const nearestY = clamp(cy, ry, ry + rh);
  const dx = cx - nearestX;
  const dy = cy - nearestY;
  return dx * dx + dy * dy < cr * cr;
}

function sanitizeTankState(
  raw: Partial<TankLiveState> | null | undefined,
  fallbackUid: string,
  fallbackRole: 'P1' | 'P2'
): TankLiveState | null {
  if (!raw || typeof raw !== 'object') return null;
  const uid = String(raw.uid || fallbackUid || '').trim();
  if (!uid) return null;
  const isP1 = (raw.role || fallbackRole) === 'P1';
  return {
    uid,
    name: String(raw.name || 'Player').slice(0, 32),
    role: isP1 ? 'P1' : 'P2',
    color: String(raw.color || (isP1 ? '#06B6D4' : '#F59E0B')),
    x: Number.isFinite(raw.x) ? Number(raw.x) : 800,
    y: Number.isFinite(raw.y) ? Number(raw.y) : isP1 ? 1120 : 80,
    angle: Number.isFinite(raw.angle) ? Number(raw.angle) : isP1 ? -Math.PI / 2 : Math.PI / 2,
    hp: Number.isFinite(raw.hp) ? Number(raw.hp) : 100,
    maxHp: Number.isFinite(raw.maxHp) ? Number(raw.maxHp) : 100,
    score: Number.isFinite(raw.score) ? Number(raw.score) : 0,
    kills: Number.isFinite(raw.kills) ? Number(raw.kills) : 0,
    isAlive: typeof raw.isAlive === 'boolean' ? raw.isAlive : true,
    shieldUntil: Number(raw.shieldUntil || 0),
    rapidUntil: Number(raw.rapidUntil || 0),
    speedUntil: Number(raw.speedUntil || 0),
    respawnAt: Number(raw.respawnAt || 0),
    updatedAt: Number(raw.updatedAt || Date.now()),
  };
}

interface TankBattleArenaProps {
  room: GameRoomDoc;
  actor: GamingActor;
  onMatchFinish: (outcome: 'win' | 'loss' | 'draw', summary: string, points: number) => void;
}

export const TankBattleArena: React.FC<TankBattleArenaProps> = ({
  room,
  actor,
  onMatchFinish,
}) => {
  const arenaRootRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const roomRef = useRef<GameRoomDoc>(room);
  roomRef.current = room;

  const safeSeats = Array.isArray(room.seats) ? room.seats.filter((s) => s && s.uid) : [];
  const isHost = room.hostUid === actor.uid;
  const mySeatIdx = Math.max(0, safeSeats.findIndex((s) => s.uid === actor.uid));
  const myRole: 'P1' | 'P2' = mySeatIdx === 0 ? 'P1' : 'P2';
  const opponentSeat = safeSeats.find((s) => s.uid !== actor.uid);

  const initialLocalTank =
    sanitizeTankState(room.liveTanks?.[actor.uid], actor.uid, myRole) ||
    createTankSpawn(actor.uid, actor.name, myRole);
  if (initialLocalTank.shieldUntil > Date.now() + SPAWN_SHIELD_MS) {
    initialLocalTank.shieldUntil = Date.now() + SPAWN_SHIELD_MS;
  }
  const localTankRef = useRef<TankLiveState>(initialLocalTank);
  const localHpRef = useRef<number>(initialLocalTank.hp);
  const localKillsRef = useRef<number>(initialLocalTank.kills);
  const botTankRef = useRef<TankLiveState>(
    sanitizeTankState(room.liveTanks?.[BOT_UID], BOT_UID, 'P2') ||
      createTankSpawn(BOT_UID, opponentSeat?.name || 'JIT AI Rival', 'P2')
  );

  // Latest Firestore target states + smoothed 60fps interpolated copies
  const remoteTanksTargetRef = useRef<Record<string, TankLiveState>>({});
  const smoothedRemoteTanksRef = useRef<Record<string, TankLiveState>>({});

  // Local shooter bullets vs live simulated remote bullets (per-uid channels) & deduplicated hits/KOs
  const localBulletsRef = useRef<TankLiveBullet[]>([]);
  const remoteBulletsSimRef = useRef<Map<string, TankLiveBullet>>(new Map());
  const seenRemoteHitsRef = useRef<Set<string>>(new Set());
  const myCombatEventsRef = useRef<TankLiveHitEvent[]>([]);
  const processedHitIdsRef = useRef<Set<string>>(new Set());
  const processedKoIdsRef = useRef<Set<string>>(new Set());
  const lastResetKeyRef = useRef<string>(`${room.roomCode}:${String(room.boardState?.roundId || '')}`);
  const flushSyncRef = useRef<(nowMs: number) => void>(() => {});

  const enemyBotsRef = useRef<EnemyBot[]>(createInitialEnemyBots());
  const brokenBricksRef = useRef<Record<string, boolean>>(room.boardState?.bricksBroken || {});
  const powerUpsRef = useRef<TankPowerUpItem[]>(
    Array.isArray(room.boardState?.powerUps)
      ? room.boardState.powerUps
      : createInitialTankPowerUps()
  );

  const keysRef = useRef<Record<string, boolean>>({});
  const joystickRef = useRef<{ active: boolean; dx: number; dy: number; knobX: number; knobY: number }>({
    active: false,
    dx: 0,
    dy: 0,
    knobX: 0,
    knobY: 0,
  });
  const [joyKnob, setJoyKnob] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const lastShotAtRef = useRef<number>(0);
  const lastBotTankShotAtRef = useRef<number>(0);
  const finishReportedRef = useRef<boolean>(false);

  const [hudState, setHudState] = useState<{
    tanksList: TankLiveState[];
    myHp: number;
    myKills: number;
    shieldLeftSec: number;
    rapidLeftSec: number;
    speedLeftSec: number;
  }>({
    tanksList: Object.values(room.liveTanks || {}).filter(Boolean),
    myHp: 100,
    myKills: 0,
    shieldLeftSec: 0,
    rapidLeftSec: 0,
    speedLeftSec: 0,
  });

  // Auto-focus the game arena on match start so WASD / Arrow Keys / Space respond immediately
  useEffect(() => {
    const focusTimer = window.setTimeout(() => {
      arenaRootRef.current?.focus({ preventScroll: true });
    }, 40);
    return () => window.clearTimeout(focusTimer);
  }, [room.roomCode, room.status]);

  // Reset local state ONLY when roomCode or roundId changes (rematch / new match)
  const roundId = String(room.boardState?.roundId || '');
  useEffect(() => {
    const resetKey = `${room.roomCode}:${roundId}`;
    if (lastResetKeyRef.current === resetKey) return;
    lastResetKeyRef.current = resetKey;
    const nowMs = Date.now();
    finishReportedRef.current = false;
    const fresh = createTankSpawn(actor.uid, actor.name, myRole, nowMs);
    fresh.shieldUntil = nowMs + SPAWN_SHIELD_MS;
    localTankRef.current = fresh;
    localHpRef.current = 100;
    localKillsRef.current = 0;
    const freshBot = createTankSpawn(
      BOT_UID,
      roomRef.current?.seats?.[1]?.name || 'JIT AI Rival',
      'P2',
      nowMs
    );
    freshBot.shieldUntil = nowMs + SPAWN_SHIELD_MS;
    botTankRef.current = freshBot;
    localBulletsRef.current = [];
    remoteBulletsSimRef.current.clear();
    seenRemoteHitsRef.current.clear();
    myCombatEventsRef.current = [];
    processedHitIdsRef.current.clear();
    processedKoIdsRef.current.clear();
    smoothedRemoteTanksRef.current = {};
    enemyBotsRef.current = createInitialEnemyBots();
    brokenBricksRef.current = {};
    powerUpsRef.current = createInitialTankPowerUps();
  }, [room.roomCode, roundId, actor.uid, actor.name, myRole]);

  const applyDamageToLocalPlayer = (
    damage: number,
    attackerUid: string,
    bulletId: string,
    nowMs: number
  ) => {
    const me = localTankRef.current;
    if (!me.isAlive || me.shieldUntil > nowMs || roomRef.current?.status === 'finished') return;
    if (processedHitIdsRef.current.has(bulletId)) return;
    processedHitIdsRef.current.add(bulletId);

    const nextHp = Math.max(0, localHpRef.current - damage);
    localHpRef.current = nextHp;
    me.hp = nextHp;

    if (nextHp === 0) {
      soundFx.playExplosion();
      me.isAlive = false;
      me.respawnAt = nowMs + 2000;
      if (attackerUid === BOT_UID && isHost && roomRef.current?.isBotMatch) {
        botTankRef.current.kills += 1;
        botTankRef.current.score += 100;
      } else if (attackerUid && attackerUid !== actor.uid && !attackerUid.startsWith('ebot_')) {
        myCombatEventsRef.current = [
          ...myCombatEventsRef.current.slice(-14),
          {
            id: `ko_${bulletId}`,
            kind: 'ko',
            bulletId,
            attackerUid,
            targetUid: actor.uid,
            dmg: damage,
            ts: nowMs,
          },
        ];
      }
    } else {
      soundFx.playError();
    }

    setHudState((prev) => ({
      ...prev,
      myHp: localHpRef.current,
      myKills: localKillsRef.current,
    }));
    flushSyncRef.current(nowMs);
  };

  const creditKillToLocalPlayer = (koId: string, nowMs: number) => {
    if (processedKoIdsRef.current.has(koId)) return;
    processedKoIdsRef.current.add(koId);
    localKillsRef.current += 1;
    localTankRef.current.kills = localKillsRef.current;
    localTankRef.current.score += 100;
    soundFx.playExplosion();
    setHudState((prev) => ({
      ...prev,
      myHp: localHpRef.current,
      myKills: localKillsRef.current,
    }));
    flushSyncRef.current(nowMs);
  };

  // Ingest live Firestore snapshot updates safely (no undefined slot crashes)
  useEffect(() => {
    const rawTanks = room.liveTanks && typeof room.liveTanks === 'object' ? room.liveTanks : {};
    const nextTargets: Record<string, TankLiveState> = {};

    Object.entries(rawTanks).forEach(([key, val]) => {
      const seatMatch = safeSeats.find((s) => s.uid === key);
      const fallbackRole: 'P1' | 'P2' =
        seatMatch && safeSeats.indexOf(seatMatch) === 0 ? 'P1' : 'P2';
      const clean = sanitizeTankState(val, key, fallbackRole);
      if (!clean) return;
      nextTargets[clean.uid] = clean;

      if (clean.uid === actor.uid) {
        if (clean.kills > localKillsRef.current) {
          localKillsRef.current = clean.kills;
          localTankRef.current.kills = clean.kills;
          localTankRef.current.score = Math.max(localTankRef.current.score, clean.score);
        }
      } else if (!smoothedRemoteTanksRef.current[clean.uid]) {
        smoothedRemoteTanksRef.current[clean.uid] = { ...clean };
      }
    });
    remoteTanksTargetRef.current = nextTargets;

    // Process incoming deduplicated hit / KO events from opponent
    const nowMs = Date.now();
    if (room.liveHitsByUid && typeof room.liveHitsByUid === 'object') {
      Object.values(room.liveHitsByUid).forEach((arr) => {
        if (!Array.isArray(arr)) return;
        arr.forEach((ev) => {
          if (!ev || !ev.id || nowMs - (ev.ts || 0) > 5000) return;
          if (ev.kind === 'hit' && ev.targetUid === actor.uid) {
            applyDamageToLocalPlayer(ev.dmg || HIT_DAMAGE, ev.attackerUid, ev.bulletId, nowMs);
          } else if (ev.kind === 'ko' && ev.attackerUid === actor.uid) {
            creditKillToLocalPlayer(ev.id, nowMs);
          }
        });
      });
    }
    const incomingBullets: TankLiveBullet[] = [];
    if (room.liveBulletsByUid && typeof room.liveBulletsByUid === 'object') {
      Object.values(room.liveBulletsByUid).forEach((arr) => {
        if (Array.isArray(arr)) {
          arr.forEach((b) => {
            if (b && b.id && Number.isFinite(b.x) && Number.isFinite(b.y)) {
              incomingBullets.push(b);
            }
          });
        }
      });
    }
    if (Array.isArray(room.liveBullets)) {
      room.liveBullets.forEach((b) => {
        if (b && b.id && Number.isFinite(b.x) && Number.isFinite(b.y)) {
          incomingBullets.push(b);
        }
      });
    }

    const activeRemoteIds = new Set<string>();
    incomingBullets.forEach((b) => {
      if (b.ownerUid === actor.uid) return;
      if (isHost && room.isBotMatch && b.ownerUid === BOT_UID) return;
      if (nowMs - (b.createdAt || 0) > 2200) return;
      activeRemoteIds.add(b.id);
      if (!remoteBulletsSimRef.current.has(b.id) && !seenRemoteHitsRef.current.has(b.id)) {
        remoteBulletsSimRef.current.set(b.id, { ...b });
      }
    });

    // Prune bullets removed by their owner or expired
    Array.from(remoteBulletsSimRef.current.keys()).forEach((id) => {
      const simB = remoteBulletsSimRef.current.get(id);
      if (!simB || nowMs - (simB.createdAt || 0) > 2200) {
        remoteBulletsSimRef.current.delete(id);
      }
    });

    if (room.boardState?.bricksBroken && typeof room.boardState.bricksBroken === 'object') {
      brokenBricksRef.current = {
        ...brokenBricksRef.current,
        ...room.boardState.bricksBroken,
      };
    }
    if (Array.isArray(room.boardState?.powerUps)) {
      powerUpsRef.current = room.boardState.powerUps;
    }

    if (room.status === 'finished' && room.winnerUid && !finishReportedRef.current) {
      finishReportedRef.current = true;
      const won = room.winnerUid === actor.uid;
      const winnerName =
        safeSeats.find((s) => s.uid === room.winnerUid)?.name ||
        nextTargets[room.winnerUid]?.name ||
        'Winner';
      onMatchFinish(
        won ? 'win' : 'loss',
        won ? `Arena Champion (${localTankRef.current.kills} KOs)` : `${winnerName} won Tank Battle`,
        won ? 60 : 15
      );
    }
  }, [room, actor.uid, isHost, onMatchFinish]);

  const fireWeapon = (shooter: TankLiveState, nowMs: number) => {
    if (!shooter || !shooter.isAlive) return;
    const cooldown = shooter.rapidUntil > nowMs ? 180 : 360;
    const lastRef = shooter.uid === actor.uid ? lastShotAtRef : lastBotTankShotAtRef;
    if (nowMs - lastRef.current < cooldown) return;
    lastRef.current = nowMs;
    if (shooter.uid === actor.uid) soundFx.playMove();
    const muzzleDist = TANK_RADIUS + 10;
    const bullet: TankLiveBullet = {
      id: `blt_${shooter.uid}_${nowMs}_${Math.random().toString(36).slice(2, 5)}`,
      ownerUid: shooter.uid,
      color: shooter.color || '#FDE047',
      x: Number((shooter.x + Math.cos(shooter.angle) * muzzleDist).toFixed(1)),
      y: Number((shooter.y + Math.sin(shooter.angle) * muzzleDist).toFixed(1)),
      vx: Number((Math.cos(shooter.angle) * BULLET_SPEED).toFixed(1)),
      vy: Number((Math.sin(shooter.angle) * BULLET_SPEED).toFixed(1)),
      createdAt: nowMs,
    };
    localBulletsRef.current = [...localBulletsRef.current.slice(-16), bullet];
  };

  // Global keyboard listeners (work immediately without needing canvas click)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space', ' '].includes(e.key)) {
        e.preventDefault();
      }
      keysRef.current[e.key.toLowerCase()] = true;
      if (e.key === ' ' || e.code === 'Space') {
        fireWeapon(localTankRef.current, Date.now());
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      keysRef.current[e.key.toLowerCase()] = false;
    };
    const onBlur = () => {
      keysRef.current = {};
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [actor.uid]);

  // Periodic ~80ms Firestore `liveTanks.{uid}` + `liveBulletsByUid.{uid}` + `liveHitsByUid.{uid}` sync
  useEffect(() => {
    const flushNow = (nowMs = Date.now()) => {
      const liveRoom = roomRef.current;
      if (!liveRoom || liveRoom.status === 'finished') return;
      const myTank: TankLiveState = {
        ...localTankRef.current,
        hp: localHpRef.current,
        kills: localKillsRef.current,
      };
      const myBullets = localBulletsRef.current.filter((b) => nowMs - b.createdAt < 2100);
      myCombatEventsRef.current = myCombatEventsRef.current
        .filter((ev) => nowMs - ev.ts < 4500)
        .slice(-16);

      const winnerUid =
        localKillsRef.current >= KILL_TARGET
          ? actor.uid
          : isHost && liveRoom.isBotMatch && botTankRef.current.kills >= KILL_TARGET
          ? BOT_UID
          : null;

      void syncTankLiveFrame({
        roomCode: liveRoom.roomCode,
        uid: actor.uid,
        tank: myTank,
        bullets: myBullets.filter(
          (b) => b.ownerUid === actor.uid || (isHost && b.ownerUid.startsWith('ebot_'))
        ),
        hits: myCombatEventsRef.current,
        ...(isHost
          ? {
              boardPatch: {
                bricksBroken: brokenBricksRef.current,
                powerUps: powerUpsRef.current,
              },
            }
          : {}),
        scoresPatch: { [actor.uid]: myTank.score },
        winnerUid,
      });

      if (isHost && liveRoom.isBotMatch) {
        void syncTankLiveFrame({
          roomCode: liveRoom.roomCode,
          uid: BOT_UID,
          tank: botTankRef.current,
          bullets: myBullets.filter((b) => b.ownerUid === BOT_UID),
          scoresPatch: { [BOT_UID]: botTankRef.current.score },
          winnerUid,
        });
      }
    };
    flushSyncRef.current = flushNow;

    if (room.status === 'finished') return;
    const interval = window.setInterval(() => {
      flushNow(Date.now());
    }, SYNC_INTERVAL_MS);

    return () => {
      flushSyncRef.current = () => {};
      window.clearInterval(interval);
    };
  }, [room.roomCode, room.status, actor.uid, isHost]);

  // 60FPS Physics, Interpolation & Renderer Loop
  useEffect(() => {
    let rafId = 0;
    let lastTime = performance.now();
    let lastHudUpdate = 0;

    const isBlockedAt = (nx: number, ny: number, radius: number): boolean => {
      if (nx < radius + 12 || nx > ARENA_W - radius - 12 || ny < radius + 12 || ny > ARENA_H - radius - 12) {
        return true;
      }
      for (const r of RIVER_SEGMENTS) {
        if (circleIntersectsRect(nx, ny, radius, r.x, r.y, r.w, r.h)) return true;
      }
      for (const w of STATIC_WALLS) {
        if (w.destructible && brokenBricksRef.current[w.id]) continue;
        if (circleIntersectsRect(nx, ny, radius, w.x, w.y, w.w, w.h)) return true;
      }
      return false;
    };

    const moveTankWithSlide = (tank: TankLiveState, dx: number, dy: number, speed: number, dt: number) => {
      const len = Math.hypot(dx, dy);
      if (len < 0.05) return;
      const vx = (dx / len) * speed * dt;
      const vy = (dy / len) * speed * dt;
      tank.angle = Math.atan2(dy, dx);
      if (!isBlockedAt(tank.x + vx, tank.y, TANK_RADIUS)) tank.x += vx;
      if (!isBlockedAt(tank.x, tank.y + vy, TANK_RADIUS)) tank.y += vy;
    };

    const step = (nowPerf: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (nowPerf - lastTime) / 1000));
      lastTime = nowPerf;
      const nowMs = Date.now();
      const liveRoom = roomRef.current;
      if (!liveRoom) {
        rafId = window.requestAnimationFrame(step);
        return;
      }

      // 1. Update local player tank immediately at 60 FPS (use liveHpRef & localKillsRef)
      const me = localTankRef.current;
      me.hp = localHpRef.current;
      me.kills = localKillsRef.current;
      if (liveRoom.status !== 'finished') {
        if (!me.isAlive && me.respawnAt > 0 && nowMs >= me.respawnAt) {
          const spawn = createTankSpawn(actor.uid, actor.name, myRole, nowMs);
          me.x = spawn.x;
          me.y = spawn.y;
          me.angle = spawn.angle;
          localHpRef.current = 100;
          me.hp = 100;
          me.isAlive = true;
          me.shieldUntil = nowMs + SPAWN_SHIELD_MS;
          me.respawnAt = 0;
          flushSyncRef.current(nowMs);
        }
        if (me.isAlive) {
          const k = keysRef.current;
          let mx = joystickRef.current.active ? joystickRef.current.dx : 0;
          let my = joystickRef.current.active ? joystickRef.current.dy : 0;
          if (k['w'] || k['arrowup']) my -= 1;
          if (k['s'] || k['arrowdown']) my += 1;
          if (k['a'] || k['arrowleft']) mx -= 1;
          if (k['d'] || k['arrowright']) mx += 1;
          const speed = me.speedUntil > nowMs ? 320 : 230;
          moveTankWithSlide(me, mx, my, speed, dt);

          // Power-up pickups
          powerUpsRef.current = powerUpsRef.current.map((pu) => {
            if (Math.hypot(me.x - pu.x, me.y - pu.y) < TANK_RADIUS + 20) {
              soundFx.playWin();
              if (pu.type === 'shield') me.shieldUntil = nowMs + 7000;
              if (pu.type === 'rapid') me.rapidUntil = nowMs + 7000;
              if (pu.type === 'speed') me.speedUntil = nowMs + 7000;
              return {
                ...pu,
                x: 200 + Math.floor(Math.random() * 1200),
                y: 260 + Math.floor(Math.random() * 680),
              };
            }
            return pu;
          });
        }
      }

      // 2. Smoothly interpolate opponent tanks toward latest Firestore snapshot
      const combinedTanksMap: Record<string, TankLiveState> = {
        [actor.uid]: me,
      };
      const lerpFactor = Math.min(1, dt * 16);
      Object.entries(remoteTanksTargetRef.current).forEach(([uid, target]) => {
        if (!target || uid === actor.uid) return;
        if (isHost && liveRoom.isBotMatch && uid === BOT_UID) return;
        const prev = smoothedRemoteTanksRef.current[uid];
        if (!prev || Math.hypot(target.x - prev.x, target.y - prev.y) > 220) {
          smoothedRemoteTanksRef.current[uid] = { ...target };
        } else {
          prev.x += (target.x - prev.x) * lerpFactor;
          prev.y += (target.y - prev.y) * lerpFactor;
          prev.angle = lerpAngle(prev.angle, target.angle, lerpFactor);
          prev.hp = target.hp;
          prev.maxHp = target.maxHp;
          prev.score = target.score;
          prev.kills = target.kills;
          prev.isAlive = target.isAlive;
          prev.shieldUntil = target.shieldUntil;
          prev.rapidUntil = target.rapidUntil;
          prev.speedUntil = target.speedUntil;
          prev.name = target.name;
          prev.role = target.role;
          prev.color = target.color;
        }
        combinedTanksMap[uid] = smoothedRemoteTanksRef.current[uid];
      });

      // Host AI opponent tank when in AI Bot match
      if (isHost && liveRoom.isBotMatch) {
        const botTank = botTankRef.current;
        if (!botTank.isAlive && botTank.respawnAt > 0 && nowMs >= botTank.respawnAt) {
          const respawn = createTankSpawn(BOT_UID, botTank.name, 'P2', nowMs);
          botTank.x = respawn.x;
          botTank.y = respawn.y;
          botTank.hp = 100;
          botTank.isAlive = true;
          botTank.shieldUntil = nowMs + SPAWN_SHIELD_MS;
          botTank.respawnAt = 0;
        }
        if (botTank.isAlive && liveRoom.status !== 'finished') {
          const dist = Math.hypot(me.x - botTank.x, me.y - botTank.y);
          const dx = me.x - botTank.x;
          const dy = me.y - botTank.y;
          if (dist > 220) {
            moveTankWithSlide(botTank, dx, dy, 185, dt);
          } else {
            botTank.angle = Math.atan2(dy, dx);
          }
          if (me.isAlive && dist < 560) {
            fireWeapon(botTank, nowMs);
          }
        }
        combinedTanksMap[BOT_UID] = botTank;
      }

      const allTanks = Object.values(combinedTanksMap).filter(Boolean);

      // 3. Balanced Enemy Patrol Bots (max 2 total, split 1->P1 and 1->P2 evenly)
      if (isHost && liveRoom.status !== 'finished') {
        const p1Tank = allTanks.find((t) => t.role === 'P1' && t.isAlive);
        const p2Tank = allTanks.find((t) => t.role === 'P2' && t.isAlive);

        enemyBotsRef.current.forEach((eb) => {
          if (!eb.alive && eb.respawnAt > 0 && nowMs >= eb.respawnAt) {
            eb.alive = true;
            eb.hp = 60;
            eb.x = eb.homeX;
            eb.y = eb.homeY;
          }
          if (!eb.alive) return;

          // Strict 1-bot-per-player split: ebot_1 targets P1 only, ebot_2 targets P2 only
          const assignedTarget = eb.targetRole === 'P1' ? p1Tank : p2Tank;
          if (assignedTarget) {
            const dx = assignedTarget.x - eb.x;
            const dy = assignedTarget.y - eb.y;
            const dist = Math.hypot(dx, dy);
            eb.angle = Math.atan2(dy, dx);
            if (dist > 220) {
              const stepX = (dx / Math.max(1, dist)) * 120 * dt;
              const stepY = (dy / Math.max(1, dist)) * 120 * dt;
              if (!isBlockedAt(eb.x + stepX, eb.y, 20)) eb.x += stepX;
              if (!isBlockedAt(eb.x, eb.y + stepY, 20)) eb.y += stepY;
            }
            if (dist < 470 && nowMs - eb.lastShotAt > 1550) {
              eb.lastShotAt = nowMs;
              localBulletsRef.current = [
                ...localBulletsRef.current.slice(-18),
                {
                  id: `eb_${eb.id}_${nowMs}`,
                  ownerUid: eb.id,
                  color: '#EF4444',
                  x: eb.x + Math.cos(eb.angle) * 26,
                  y: eb.y + Math.sin(eb.angle) * 26,
                  vx: Math.cos(eb.angle) * 420,
                  vy: Math.sin(eb.angle) * 420,
                  createdAt: nowMs,
                },
              ];
            }
          } else {
            // If assigned player is respawning or absent, gently hold/return toward home flank (never gang up)
            const dxHome = eb.homeX - eb.x;
            const dyHome = eb.homeY - eb.y;
            const homeDist = Math.hypot(dxHome, dyHome);
            if (homeDist > 12) {
              eb.angle = Math.atan2(dyHome, dxHome);
              const stepX = (dxHome / homeDist) * 90 * dt;
              const stepY = (dyHome / homeDist) * 90 * dt;
              if (!isBlockedAt(eb.x + stepX, eb.y, 20)) eb.x += stepX;
              if (!isBlockedAt(eb.x, eb.y + stepY, 20)) eb.y += stepY;
            }
          }
        });
      }

      // 4. Advance local bullets & check collisions
      const nextLocalBullets: TankLiveBullet[] = [];
      for (const b of localBulletsRef.current) {
        if (nowMs - b.createdAt > 2000) continue;
        b.x += b.vx * dt;
        b.y += b.vy * dt;
        if (b.x < 10 || b.x > ARENA_W - 10 || b.y < 10 || b.y > ARENA_H - 10) continue;

        let hitWall = false;
        for (const w of STATIC_WALLS) {
          if (w.destructible && brokenBricksRef.current[w.id]) continue;
          if (circleIntersectsRect(b.x, b.y, 5, w.x, w.y, w.w, w.h)) {
            hitWall = true;
            if (w.destructible) brokenBricksRef.current[w.id] = true;
            break;
          }
        }
        if (hitWall) continue;

        let consumed = false;
        for (const eb of enemyBotsRef.current) {
          if (!eb.alive || b.ownerUid === eb.id) continue;
          if (Math.hypot(b.x - eb.x, b.y - eb.y) < 22) {
            consumed = true;
            eb.hp -= 30;
            if (eb.hp <= 0) {
              eb.alive = false;
              eb.respawnAt = nowMs + 4500;
              if (b.ownerUid === actor.uid) {
                me.score += 25;
                soundFx.playCapture();
              }
            }
            break;
          }
        }
        if (consumed) continue;

        for (const t of allTanks) {
          if (!t.isAlive || b.ownerUid === t.uid || t.shieldUntil > nowMs) continue;
          if (Math.hypot(b.x - t.x, b.y - t.y) < TANK_RADIUS + 4) {
            consumed = true;
            if (t.uid === actor.uid) {
              // Enemy bot or Host AI rival bullet hits local player
              applyDamageToLocalPlayer(HIT_DAMAGE, b.ownerUid, b.id, nowMs);
            } else if (t.uid === BOT_UID && isHost) {
              t.hp = Math.max(0, t.hp - HIT_DAMAGE);
              if (t.hp === 0) {
                t.isAlive = false;
                t.respawnAt = nowMs + 2000;
                if (b.ownerUid === actor.uid) {
                  creditKillToLocalPlayer(`ko_${b.id}`, nowMs);
                }
              } else if (b.ownerUid === actor.uid) {
                soundFx.playCapture();
              }
            } else if (t.uid !== actor.uid) {
              // Bullet hit remote player: emit deduplicated hit event so victim takes -20 HP cleanly
              if (b.ownerUid === actor.uid || (isHost && b.ownerUid.startsWith('ebot_'))) {
                const nextEstHp = Math.max(0, t.hp - HIT_DAMAGE);
                t.hp = nextEstHp;
                if (nextEstHp === 0) {
                  t.isAlive = false;
                }
                myCombatEventsRef.current = [
                  ...myCombatEventsRef.current.slice(-14),
                  {
                    id: `hit_${b.id}`,
                    kind: 'hit',
                    bulletId: b.id,
                    attackerUid: b.ownerUid,
                    targetUid: t.uid,
                    dmg: HIT_DAMAGE,
                    ts: nowMs,
                  },
                ];
                if (b.ownerUid === actor.uid) {
                  me.score += 20;
                  soundFx.playCapture();
                }
                flushSyncRef.current(nowMs);
              }
            }
            break;
          }
        }
        if (!consumed) nextLocalBullets.push(b);
      }
      localBulletsRef.current = nextLocalBullets;

      // 5. Advance simulated remote bullets at 60 FPS & apply damage to local tank
      remoteBulletsSimRef.current.forEach((rb, id) => {
        if (nowMs - rb.createdAt > 2000) {
          remoteBulletsSimRef.current.delete(id);
          return;
        }
        rb.x += rb.vx * dt;
        rb.y += rb.vy * dt;
        if (rb.x < 10 || rb.x > ARENA_W - 10 || rb.y < 10 || rb.y > ARENA_H - 10) {
          seenRemoteHitsRef.current.add(id);
          remoteBulletsSimRef.current.delete(id);
          return;
        }
        for (const w of STATIC_WALLS) {
          if (w.destructible && brokenBricksRef.current[w.id]) continue;
          if (circleIntersectsRect(rb.x, rb.y, 5, w.x, w.y, w.w, w.h)) {
            if (w.destructible) brokenBricksRef.current[w.id] = true;
            seenRemoteHitsRef.current.add(id);
            remoteBulletsSimRef.current.delete(id);
            return;
          }
        }
        if (
          me.isAlive &&
          me.shieldUntil <= nowMs &&
          rb.ownerUid !== actor.uid &&
          Math.hypot(rb.x - me.x, rb.y - me.y) < TANK_RADIUS + 5
        ) {
          seenRemoteHitsRef.current.add(id);
          remoteBulletsSimRef.current.delete(id);
          applyDamageToLocalPlayer(HIT_DAMAGE, rb.ownerUid, id, nowMs);
        }
      });

      // 6. Render Arena Canvas + Top-Right Minimap
      const canvas = canvasRef.current;
      if (canvas) {
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.fillStyle = '#0B1324';
          ctx.fillRect(0, 0, ARENA_W, ARENA_H);
          ctx.strokeStyle = 'rgba(148, 163, 184, 0.08)';
          ctx.lineWidth = 1;
          for (let gx = 0; gx <= ARENA_W; gx += 80) {
            ctx.beginPath();
            ctx.moveTo(gx, 0);
            ctx.lineTo(gx, ARENA_H);
            ctx.stroke();
          }
          for (let gy = 0; gy <= ARENA_H; gy += 80) {
            ctx.beginPath();
            ctx.moveTo(0, gy);
            ctx.lineTo(ARENA_W, gy);
            ctx.stroke();
          }

          // North Base (P2 Gold) & South Base (P1 Cyan)
          ctx.fillStyle = 'rgba(245, 158, 11, 0.14)';
          ctx.fillRect(660, 16, 280, 128);
          ctx.strokeStyle = '#F59E0B';
          ctx.lineWidth = 2;
          ctx.strokeRect(660, 16, 280, 128);
          ctx.fillStyle = '#FCD34D';
          ctx.font = 'bold 20px sans-serif';
          ctx.textAlign = 'center';
          ctx.fillText('NORTH BASE (P2)', 800, 46);

          ctx.fillStyle = 'rgba(6, 182, 212, 0.14)';
          ctx.fillRect(660, ARENA_H - 144, 280, 128);
          ctx.strokeStyle = '#06B6D4';
          ctx.strokeRect(660, ARENA_H - 144, 280, 128);
          ctx.fillStyle = '#67E8F9';
          ctx.fillText('SOUTH BASE (P1)', 800, ARENA_H - 114);

          // River & Bridges
          ctx.fillStyle = '#0369A1';
          for (const r of RIVER_SEGMENTS) {
            ctx.fillRect(r.x, r.y, r.w, r.h);
          }
          [200, 700, 1240].forEach((bx, idx) => {
            const bw = idx === 1 ? 200 : 160;
            ctx.fillStyle = '#475569';
            ctx.fillRect(bx, 566, bw, 68);
            ctx.strokeStyle = '#94A3B8';
            ctx.strokeRect(bx, 566, bw, 68);
          });

          // Walls & Bricks
          for (const w of STATIC_WALLS) {
            if (w.destructible && brokenBricksRef.current[w.id]) continue;
            ctx.fillStyle = w.destructible ? '#B45309' : '#64748B';
            ctx.fillRect(w.x, w.y, w.w, w.h);
            ctx.strokeStyle = w.destructible ? '#F59E0B' : '#CBD5E1';
            ctx.lineWidth = 2;
            ctx.strokeRect(w.x, w.y, w.w, w.h);
          }

          // Power-Ups
          for (const pu of powerUpsRef.current) {
            ctx.beginPath();
            ctx.arc(pu.x, pu.y, 18, 0, Math.PI * 2);
            ctx.fillStyle =
              pu.type === 'shield' ? '#38BDF8' : pu.type === 'rapid' ? '#F43F5E' : '#22C55E';
            ctx.fill();
            ctx.strokeStyle = '#FFFFFF';
            ctx.lineWidth = 2;
            ctx.stroke();
            ctx.fillStyle = '#FFFFFF';
            ctx.font = 'bold 14px sans-serif';
            ctx.fillText(pu.type === 'shield' ? 'S' : pu.type === 'rapid' ? 'R' : '⚡', pu.x, pu.y + 5);
          }

          // 2 Balanced Enemy Patrol Bots
          for (const eb of enemyBotsRef.current) {
            if (!eb.alive) continue;
            ctx.save();
            ctx.translate(eb.x, eb.y);
            ctx.rotate(eb.angle);
            ctx.fillStyle = '#DC2626';
            ctx.fillRect(-18, -16, 36, 32);
            ctx.fillStyle = '#FCA5A5';
            ctx.fillRect(4, -4, 24, 8);
            ctx.restore();
          }

          // Bullets (smooth local + smooth extrapolated remote)
          remoteBulletsSimRef.current.forEach((b) => {
            ctx.beginPath();
            ctx.arc(b.x, b.y, 6, 0, Math.PI * 2);
            ctx.fillStyle = b.color || '#F59E0B';
            ctx.fill();
          });
          localBulletsRef.current.forEach((b) => {
            ctx.beginPath();
            ctx.arc(b.x, b.y, 6, 0, Math.PI * 2);
            ctx.fillStyle = b.color || '#FDE047';
            ctx.fill();
          });

          // ALL liveTanks rendered simultaneously on both screens
          allTanks.forEach((tank) => {
            if (!tank || !tank.isAlive) return;
            ctx.save();
            ctx.translate(tank.x, tank.y);

            if (tank.shieldUntil > nowMs) {
              ctx.beginPath();
              ctx.arc(0, 0, TANK_RADIUS + 10, 0, Math.PI * 2);
              ctx.strokeStyle = '#38BDF8';
              ctx.lineWidth = 3;
              ctx.stroke();
            }

            ctx.save();
            ctx.rotate(tank.angle);
            ctx.fillStyle = '#1E293B';
            ctx.fillRect(-24, -22, 48, 8);
            ctx.fillRect(-24, 14, 48, 8);
            ctx.fillStyle = tank.color || '#06B6D4';
            ctx.fillRect(-20, -16, 40, 32);
            ctx.strokeStyle = '#FFFFFF';
            ctx.lineWidth = 2;
            ctx.strokeRect(-20, -16, 40, 32);
            ctx.fillStyle = '#E2E8F0';
            ctx.fillRect(6, -5, 28, 10);
            ctx.beginPath();
            ctx.arc(0, 0, 11, 0, Math.PI * 2);
            ctx.fillStyle = '#0F172A';
            ctx.fill();
            ctx.restore();

            ctx.fillStyle = '#0F172A';
            ctx.fillRect(-32, -44, 64, 8);
            ctx.fillStyle = tank.hp > 40 ? '#10B981' : '#EF4444';
            ctx.fillRect(-32, -44, (64 * Math.max(0, tank.hp)) / (tank.maxHp || 100), 8);
            ctx.fillStyle = '#F8FAFC';
            ctx.font = 'bold 15px sans-serif';
            ctx.textAlign = 'center';
            ctx.fillText(`${tank.role}: ${tank.name}`, 0, -52);
            ctx.restore();
          });

          // Top-Right Minimap inside canvas
          const mmW = 192;
          const mmH = 144;
          const mmX = ARENA_W - mmW - 18;
          const mmY = 18;
          ctx.fillStyle = 'rgba(15, 23, 42, 0.88)';
          ctx.fillRect(mmX, mmY, mmW, mmH);
          ctx.strokeStyle = 'rgba(148, 163, 184, 0.5)';
          ctx.lineWidth = 2;
          ctx.strokeRect(mmX, mmY, mmW, mmH);

          ctx.fillStyle = 'rgba(14, 165, 233, 0.45)';
          ctx.fillRect(mmX, mmY + (572 / ARENA_H) * mmH, mmW, 7);

          enemyBotsRef.current.forEach((eb) => {
            if (!eb.alive) return;
            ctx.beginPath();
            ctx.arc(mmX + (eb.x / ARENA_W) * mmW, mmY + (eb.y / ARENA_H) * mmH, 3.5, 0, Math.PI * 2);
            ctx.fillStyle = '#EF4444';
            ctx.fill();
          });

          allTanks.forEach((tank) => {
            if (!tank || !tank.isAlive) return;
            ctx.beginPath();
            ctx.arc(mmX + (tank.x / ARENA_W) * mmW, mmY + (tank.y / ARENA_H) * mmH, 6, 0, Math.PI * 2);
            ctx.fillStyle = tank.color || '#06B6D4';
            ctx.fill();
            ctx.strokeStyle = '#FFFFFF';
            ctx.lineWidth = 1.5;
            ctx.stroke();
          });
        }
      }

      if (nowPerf - lastHudUpdate > 160) {
        lastHudUpdate = nowPerf;
        setHudState({
          tanksList: allTanks,
          myHp: localHpRef.current,
          myKills: localKillsRef.current,
          shieldLeftSec: Math.max(0, Math.ceil((me.shieldUntil - nowMs) / 1000)),
          rapidLeftSec: Math.max(0, Math.ceil((me.rapidUntil - nowMs) / 1000)),
          speedLeftSec: Math.max(0, Math.ceil((me.speedUntil - nowMs) / 1000)),
        });
      }

      rafId = window.requestAnimationFrame(step);
    };

    rafId = window.requestAnimationFrame(step);
    return () => window.cancelAnimationFrame(rafId);
  }, [actor.name, actor.uid, isHost, myRole]);

  const activeTanksCount = Math.max(1, hudState.tanksList.length);
  const expectedTanksCount = Math.max(2, safeSeats.length);

  const handleJoystickMove = (clientX: number, clientY: number, rect: DOMRect) => {
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const maxR = rect.width * 0.36;
    const rawX = clientX - cx;
    const rawY = clientY - cy;
    const dist = Math.hypot(rawX, rawY);
    const clampedDist = Math.min(maxR, dist);
    const angle = Math.atan2(rawY, rawX);
    const kx = Math.cos(angle) * clampedDist;
    const ky = Math.sin(angle) * clampedDist;
    joystickRef.current = {
      active: true,
      dx: dist > 4 ? kx / maxR : 0,
      dy: dist > 4 ? ky / maxR : 0,
      knobX: kx,
      knobY: ky,
    };
    setJoyKnob({ x: kx, y: ky });
  };

  return (
    <div
      ref={arenaRootRef}
      tabIndex={0}
      className="h-[calc(100dvh-130px)] min-h-[420px] flex flex-col gap-1.5 overflow-hidden outline-none select-none"
    >
      {/* Compact Top Telemetry + P1/P2 Score Strip */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 rounded-2xl bg-slate-900 text-white border border-slate-800 text-[11px] font-bold">
        <div className="flex items-center gap-2.5 flex-wrap">
          <span className="inline-flex items-center gap-1.5 text-emerald-400">
            <span className="w-2 h-2 rounded-full bg-emerald-400" />
            Live Sync: {activeTanksCount}/{expectedTanksCount}
          </span>
          <span className="text-slate-600">·</span>
          <span className="font-mono tabular-nums text-cyan-300">HP {hudState.myHp}</span>
          <span className="text-slate-600">·</span>
          <span className="font-mono tabular-nums text-amber-300">
            KOs {hudState.myKills}/{KILL_TARGET}
          </span>
          {hudState.shieldLeftSec > 0 && (
            <span className="inline-flex items-center gap-0.5 text-sky-300">
              <Shield className="w-3 h-3" /> {hudState.shieldLeftSec}s
            </span>
          )}
          {hudState.rapidLeftSec > 0 && (
            <span className="inline-flex items-center gap-0.5 text-rose-300">
              <Flame className="w-3 h-3" /> {hudState.rapidLeftSec}s
            </span>
          )}
          {hudState.speedLeftSec > 0 && (
            <span className="inline-flex items-center gap-0.5 text-emerald-300">
              <Gauge className="w-3 h-3" /> {hudState.speedLeftSec}s
            </span>
          )}
        </div>

        <div className="flex items-center gap-3 text-[11px]">
          {safeSeats.slice(0, 2).map((seat, idx) => {
            const t =
              hudState.tanksList.find((item) => item.uid === seat.uid) || room.liveTanks?.[seat.uid];
            return (
              <span
                key={seat.uid}
                className={`font-mono tabular-nums ${
                  idx === 0 ? 'text-cyan-300' : 'text-amber-300'
                }`}
              >
                {idx === 0 ? 'P1' : 'P2'} {seat.name.split(' ')[0]}: {t?.hp ?? 100}HP ({t?.kills ?? 0}KO)
              </span>
            );
          })}
        </div>
      </div>

      {/* Responsive Aspect-Contained Arena Canvas (100% of North & South Base Visible) */}
      <div className="relative flex-1 min-h-0 flex items-center justify-center rounded-2xl overflow-hidden border border-slate-800 bg-slate-950 shadow-inner">
        <canvas
          ref={canvasRef}
          width={ARENA_W}
          height={ARENA_H}
          className="max-w-full max-h-full w-auto h-auto aspect-[4/3] object-contain block select-none touch-none"
        />

        {room.status === 'finished' && (
          <div className="absolute inset-0 bg-slate-950/75 flex items-center justify-center p-4">
            <div className="bg-slate-900 border border-slate-700 rounded-3xl p-5 text-center max-w-sm space-y-2 shadow-2xl">
              <Trophy className="w-9 h-9 text-amber-400 mx-auto" />
              <h4 className="text-base font-black text-white">
                {room.winnerUid === actor.uid ? 'Victory! Tank Champion!' : 'Match Complete'}
              </h4>
              <p className="text-xs text-slate-300">{room.lastActionText}</p>
            </div>
          </div>
        )}
      </div>

      {/* Compact Touch Joystick + Fire Button Bar (Always Visible Above Fold) */}
      <div className="shrink-0 flex items-center justify-between gap-3 px-2 py-0.5 select-none">
        <div
          className="relative w-20 h-20 sm:w-22 sm:h-22 rounded-full bg-slate-900/95 border border-slate-700 flex items-center justify-center touch-none"
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            handleJoystickMove(e.clientX, e.clientY, e.currentTarget.getBoundingClientRect());
          }}
          onPointerMove={(e) => {
            if (!joystickRef.current.active) return;
            handleJoystickMove(e.clientX, e.clientY, e.currentTarget.getBoundingClientRect());
          }}
          onPointerUp={() => {
            joystickRef.current = { active: false, dx: 0, dy: 0, knobX: 0, knobY: 0 };
            setJoyKnob({ x: 0, y: 0 });
          }}
          onPointerCancel={() => {
            joystickRef.current = { active: false, dx: 0, dy: 0, knobX: 0, knobY: 0 };
            setJoyKnob({ x: 0, y: 0 });
          }}
        >
          <div
            className="w-9 h-9 rounded-full bg-cyan-500 shadow-lg border-2 border-white pointer-events-none"
            style={{ transform: `translate(${joyKnob.x}px, ${joyKnob.y}px)` }}
          />
        </div>

        <div className="text-center text-[11px] text-slate-500 dark:text-slate-400 leading-tight max-w-[190px]">
          <strong className="text-slate-800 dark:text-slate-200">WASD / Arrows</strong> or drag stick ·{' '}
          <strong className="text-slate-800 dark:text-slate-200">Space</strong> to fire · 2 balanced bots
        </div>

        <button
          type="button"
          onPointerDown={() => fireWeapon(localTankRef.current, Date.now())}
          className="w-20 h-20 sm:w-22 sm:h-22 rounded-full bg-rose-600 hover:bg-rose-700 active:scale-95 text-white font-black text-[11px] shadow-lg border-2 border-rose-400/60 flex flex-col items-center justify-center gap-0.5 touch-none"
        >
          <Crosshair className="w-5 h-5" />
          <span>FIRE</span>
          <Zap className="w-3 h-3 opacity-75" />
        </button>
      </div>
    </div>
  );
};
