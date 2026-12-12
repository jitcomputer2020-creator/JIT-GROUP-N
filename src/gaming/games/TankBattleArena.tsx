/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Tank Battle — Real-Time 2-Player Arena
 * - Stores & syncs `liveTanks.{uid}` and `liveBullets[]` in `game_rooms/{roomCode}` every 80ms
 * - P1 (Host) spawns at SOUTH BASE (Cyan), P2 (Opponent/Bot) spawns at NORTH BASE (Gold)
 * - Renders ALL tanks in `liveTanks` on both main canvas & top-right minimap (`Live Sync: 2/2 Tanks Active`)
 * - 4 Enemy AI Patrol Bots target P1 & P2 equally by nearest Euclidean distance
 * - Supports WASD / Arrows + Space AND responsive touch Joystick + Fire button + Power-ups (Shield, Rapid, Speed)
 */

import React, { useEffect, useRef, useState } from 'react';
import { Crosshair, Flame, Shield, Zap, Gauge, Trophy } from 'lucide-react';
import { soundFx } from '../../utils/soundFx';
import {
  BOT_UID,
  GameRoomDoc,
  GamingActor,
  TankLiveBullet,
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
const KILL_TARGET = 5;
const SYNC_INTERVAL_MS = 80;

interface EnemyBot {
  id: string;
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

function createInitialEnemyBots(): EnemyBot[] {
  return [
    { id: 'ebot_1', x: 240, y: 260, angle: Math.PI / 2, hp: 60, alive: true, respawnAt: 0, lastShotAt: 0 },
    { id: 'ebot_2', x: 1360, y: 260, angle: Math.PI / 2, hp: 60, alive: true, respawnAt: 0, lastShotAt: 0 },
    { id: 'ebot_3', x: 240, y: 940, angle: -Math.PI / 2, hp: 60, alive: true, respawnAt: 0, lastShotAt: 0 },
    { id: 'ebot_4', x: 1360, y: 940, angle: -Math.PI / 2, hp: 60, alive: true, respawnAt: 0, lastShotAt: 0 },
  ];
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function circleIntersectsRect(cx: number, cy: number, cr: number, rx: number, ry: number, rw: number, rh: number): boolean {
  const nearestX = clamp(cx, rx, rx + rw);
  const nearestY = clamp(cy, ry, ry + rh);
  const dx = cx - nearestX;
  const dy = cy - nearestY;
  return dx * dx + dy * dy < cr * cr;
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
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const roomRef = useRef<GameRoomDoc>(room);
  roomRef.current = room;

  const isHost = room.hostUid === actor.uid;
  const mySeatIdx = Math.max(0, room.seats.findIndex((s) => s.uid === actor.uid));
  const myRole: 'P1' | 'P2' = mySeatIdx === 0 ? 'P1' : 'P2';

  const localTankRef = useRef<TankLiveState>(
    room.liveTanks?.[actor.uid] || createTankSpawn(actor.uid, actor.name, myRole)
  );
  const botTankRef = useRef<TankLiveState>(
    room.liveTanks?.[BOT_UID] || createTankSpawn(BOT_UID, room.seats[1]?.name || 'JIT AI Rival', 'P2')
  );
  const remoteTanksRef = useRef<Record<string, TankLiveState>>(room.liveTanks || {});
  const localBulletsRef = useRef<TankLiveBullet[]>([]);
  const remoteBulletsRef = useRef<TankLiveBullet[]>(room.liveBullets || []);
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
    tanksList: Object.values(room.liveTanks || {}),
    myHp: 100,
    myKills: 0,
    shieldLeftSec: 0,
    rapidLeftSec: 0,
    speedLeftSec: 0,
  });

  // Reset local refs when a rematch starts a new roundId
  const roundId = String(room.boardState?.roundId || '');
  useEffect(() => {
    finishReportedRef.current = false;
    localTankRef.current = createTankSpawn(actor.uid, actor.name, myRole);
    botTankRef.current = createTankSpawn(BOT_UID, room.seats[1]?.name || 'JIT AI Rival', 'P2');
    localBulletsRef.current = [];
    enemyBotsRef.current = createInitialEnemyBots();
    brokenBricksRef.current = {};
    powerUpsRef.current = createInitialTankPowerUps();
  }, [roundId, actor.uid, actor.name, myRole]);

  // Keep latest remote tanks/bullets/bricks synced from Firestore snapshot
  useEffect(() => {
    if (room.liveTanks) {
      remoteTanksRef.current = room.liveTanks;
      const serverSelf = room.liveTanks[actor.uid];
      if (serverSelf && serverSelf.kills > localTankRef.current.kills) {
        localTankRef.current.kills = serverSelf.kills;
        localTankRef.current.score = serverSelf.score;
      }
    }
    if (Array.isArray(room.liveBullets)) {
      remoteBulletsRef.current = room.liveBullets;
    }
    if (room.boardState?.bricksBroken) {
      brokenBricksRef.current = { ...brokenBricksRef.current, ...room.boardState.bricksBroken };
    }
    if (Array.isArray(room.boardState?.powerUps)) {
      powerUpsRef.current = room.boardState.powerUps;
    }
    if (room.status === 'finished' && room.winnerUid && !finishReportedRef.current) {
      finishReportedRef.current = true;
      const won = room.winnerUid === actor.uid;
      const winnerName =
        room.seats.find((s) => s.uid === room.winnerUid)?.name ||
        room.liveTanks?.[room.winnerUid]?.name ||
        'Winner';
      onMatchFinish(
        won ? 'win' : 'loss',
        won ? `Arena Champion (${localTankRef.current.kills} KOs)` : `${winnerName} won Tank Battle`,
        won ? 60 : 15
      );
    }
  }, [room, actor.uid, onMatchFinish]);

  const fireWeapon = (shooter: TankLiveState, nowMs: number) => {
    if (!shooter.isAlive) return;
    const cooldown = shooter.rapidUntil > nowMs ? 180 : 380;
    const lastRef = shooter.uid === actor.uid ? lastShotAtRef : lastBotTankShotAtRef;
    if (nowMs - lastRef.current < cooldown) return;
    lastRef.current = nowMs;
    if (shooter.uid === actor.uid) soundFx.playMove();
    const muzzleDist = TANK_RADIUS + 10;
    const bullet: TankLiveBullet = {
      id: `blt_${shooter.uid}_${nowMs}_${Math.random().toString(36).slice(2, 5)}`,
      ownerUid: shooter.uid,
      color: shooter.color,
      x: Number((shooter.x + Math.cos(shooter.angle) * muzzleDist).toFixed(1)),
      y: Number((shooter.y + Math.sin(shooter.angle) * muzzleDist).toFixed(1)),
      vx: Number((Math.cos(shooter.angle) * BULLET_SPEED).toFixed(1)),
      vy: Number((Math.sin(shooter.angle) * BULLET_SPEED).toFixed(1)),
      createdAt: nowMs,
    };
    localBulletsRef.current = [...localBulletsRef.current.slice(-16), bullet];
  };

  // Keyboard listeners
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space', ' '].includes(e.key)) {
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag !== 'INPUT' && tag !== 'TEXTAREA') e.preventDefault();
      }
      keysRef.current[e.key.toLowerCase()] = true;
      if (e.key === ' ' || e.code === 'Space') {
        fireWeapon(localTankRef.current, Date.now());
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      keysRef.current[e.key.toLowerCase()] = false;
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, []);

  // Periodic 80ms Firestore `liveTanks.{uid}` + `liveBullets[]` sync
  useEffect(() => {
    if (room.status === 'finished') return;
    const interval = window.setInterval(() => {
      const liveRoom = roomRef.current;
      if (!liveRoom || liveRoom.status === 'finished') return;
      const nowMs = Date.now();
      const myTank = localTankRef.current;
      const myBullets = localBulletsRef.current.filter((b) => nowMs - b.createdAt < 2100);
      const otherBullets = (liveRoom.liveBullets || []).filter(
        (b) => b.ownerUid !== actor.uid && (!liveRoom.isBotMatch || b.ownerUid !== BOT_UID) && nowMs - b.createdAt < 2100
      );
      const mergedBullets = [...otherBullets, ...myBullets].slice(-24);

      const winnerUid =
        myTank.kills >= KILL_TARGET
          ? actor.uid
          : liveRoom.isBotMatch && botTankRef.current.kills >= KILL_TARGET
          ? BOT_UID
          : null;

      void syncTankLiveFrame({
        roomCode: liveRoom.roomCode,
        uid: actor.uid,
        tank: myTank,
        bullets: mergedBullets,
        boardPatch: {
          bricksBroken: brokenBricksRef.current,
          powerUps: powerUpsRef.current,
        },
        scoresPatch: { [actor.uid]: myTank.score },
        winnerUid,
      });

      if (isHost && liveRoom.isBotMatch) {
        void syncTankLiveFrame({
          roomCode: liveRoom.roomCode,
          uid: BOT_UID,
          tank: botTankRef.current,
          scoresPatch: { [BOT_UID]: botTankRef.current.score },
          winnerUid,
        });
      }
    }, SYNC_INTERVAL_MS);

    return () => window.clearInterval(interval);
  }, [room.roomCode, room.status, actor.uid, isHost]);

  // 60FPS Animation + Physics Loop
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
      const dt = Math.min(0.05, (nowPerf - lastTime) / 1000);
      lastTime = nowPerf;
      const nowMs = Date.now();
      const liveRoom = roomRef.current;

      // 1. Update local player tank
      const me = localTankRef.current;
      if (liveRoom.status !== 'finished') {
        if (!me.isAlive && me.respawnAt > 0 && nowMs >= me.respawnAt) {
          const spawn = createTankSpawn(actor.uid, actor.name, myRole, nowMs);
          me.x = spawn.x;
          me.y = spawn.y;
          me.angle = spawn.angle;
          me.hp = 100;
          me.isAlive = true;
          me.shieldUntil = nowMs + 3000;
          me.respawnAt = 0;
        }
        if (me.isAlive) {
          const k = keysRef.current;
          let mx = joystickRef.current.active ? joystickRef.current.dx : 0;
          let my = joystickRef.current.active ? joystickRef.current.dy : 0;
          if (k['w'] || k['arrowup']) my -= 1;
          if (k['s'] || k['arrowdown']) my += 1;
          if (k['a'] || k['arrowleft']) mx -= 1;
          if (k['d'] || k['arrowright']) mx += 1;
          const speed = me.speedUntil > nowMs ? 320 : 225;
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

      // 2. Host simulates AI Opponent (when isBotMatch) + 4 Enemy Patrol Bots targeting P1 & P2 equally
      const combinedTanksMap: Record<string, TankLiveState> = {
        ...remoteTanksRef.current,
        [actor.uid]: me,
      };
      if (isHost && liveRoom.isBotMatch) {
        const botTank = botTankRef.current;
        if (!botTank.isAlive && botTank.respawnAt > 0 && nowMs >= botTank.respawnAt) {
          const respawn = createTankSpawn(BOT_UID, botTank.name, 'P2', nowMs);
          botTank.x = respawn.x;
          botTank.y = respawn.y;
          botTank.hp = 100;
          botTank.isAlive = true;
          botTank.shieldUntil = nowMs + 3000;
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

      const allTanks = Object.values(combinedTanksMap);
      if (isHost && liveRoom.status !== 'finished') {
        enemyBotsRef.current.forEach((eb) => {
          if (!eb.alive && eb.respawnAt > 0 && nowMs >= eb.respawnAt) {
            eb.alive = true;
            eb.hp = 60;
            eb.x = eb.id.endsWith('1') || eb.id.endsWith('3') ? 240 : 1360;
            eb.y = eb.id.endsWith('1') || eb.id.endsWith('2') ? 240 : 960;
          }
          if (!eb.alive) return;
          // Target P1 and P2 equally by nearest Euclidean distance!
          const livingHumans = allTanks.filter((t) => t.isAlive);
          if (livingHumans.length > 0) {
            let nearest = livingHumans[0];
            let bestDist = Math.hypot(nearest.x - eb.x, nearest.y - eb.y);
            for (let i = 1; i < livingHumans.length; i++) {
              const d = Math.hypot(livingHumans[i].x - eb.x, livingHumans[i].y - eb.y);
              if (d < bestDist) {
                bestDist = d;
                nearest = livingHumans[i];
              }
            }
            const dx = nearest.x - eb.x;
            const dy = nearest.y - eb.y;
            eb.angle = Math.atan2(dy, dx);
            if (bestDist > 210) {
              const stepX = (dx / Math.max(1, bestDist)) * 125 * dt;
              const stepY = (dy / Math.max(1, bestDist)) * 125 * dt;
              if (!isBlockedAt(eb.x + stepX, eb.y, 20)) eb.x += stepX;
              if (!isBlockedAt(eb.x, eb.y + stepY, 20)) eb.y += stepY;
            }
            if (bestDist < 480 && nowMs - eb.lastShotAt > 1450) {
              eb.lastShotAt = nowMs;
              localBulletsRef.current = [
                ...localBulletsRef.current.slice(-18),
                {
                  id: `eb_${eb.id}_${nowMs}`,
                  ownerUid: eb.id,
                  color: '#EF4444',
                  x: eb.x + Math.cos(eb.angle) * 26,
                  y: eb.y + Math.sin(eb.angle) * 26,
                  vx: Math.cos(eb.angle) * 430,
                  vy: Math.sin(eb.angle) * 430,
                  createdAt: nowMs,
                },
              ];
            }
          }
        });
      }

      // 3. Advance local bullets & check collisions against walls, enemy bots & local tank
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
        // Hit patrol enemy bots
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

        // Hit rival player / AI rival tank
        for (const t of allTanks) {
          if (!t.isAlive || b.ownerUid === t.uid || t.shieldUntil > nowMs) continue;
          if (Math.hypot(b.x - t.x, b.y - t.y) < TANK_RADIUS + 4) {
            consumed = true;
            if (t.uid === BOT_UID && isHost) {
              t.hp = Math.max(0, t.hp - 25);
              if (t.hp === 0) {
                t.isAlive = false;
                t.respawnAt = nowMs + 2500;
                if (b.ownerUid === actor.uid) {
                  me.kills += 1;
                  me.score += 100;
                  soundFx.playWin();
                }
              }
            } else if (b.ownerUid === actor.uid && t.uid !== actor.uid) {
              // Optimistic local kill/hit feedback for human opponent hits
              me.score += 20;
              if (t.hp <= 25) {
                me.kills += 1;
                me.score += 100;
                soundFx.playWin();
              }
            }
            break;
          }
        }
        if (!consumed) nextLocalBullets.push(b);
      }
      localBulletsRef.current = nextLocalBullets;

      // Incoming remote bullets damaging local player tank
      if (me.isAlive && me.shieldUntil <= nowMs) {
        for (const rb of remoteBulletsRef.current) {
          if (rb.ownerUid === actor.uid || nowMs - rb.createdAt > 1800) continue;
          const ageSec = Math.max(0, (nowMs - rb.createdAt) / 1000);
          const rx = rb.x + rb.vx * Math.min(0.15, dt);
          const ry = rb.y + rb.vy * Math.min(0.15, dt);
          if (ageSec < 1.8 && Math.hypot(rx - me.x, ry - me.y) < TANK_RADIUS + 5) {
            me.hp = Math.max(0, me.hp - 25);
            soundFx.playError();
            if (me.hp === 0) {
              me.isAlive = false;
              me.respawnAt = nowMs + 2500;
            }
            break;
          }
        }
      }

      // 4. Render Arena Canvas + Top-Right Minimap
      const canvas = canvasRef.current;
      if (canvas) {
        const ctx = canvas.getContext('2d');
        if (ctx) {
          // Ground grid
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
          // Bridges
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

          // Enemy Patrol Bots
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

          // Bullets (local + remote)
          const drawBullets = new Map<string, TankLiveBullet>();
          [...remoteBulletsRef.current, ...localBulletsRef.current].forEach((b) =>
            drawBullets.set(b.id, b)
          );
          drawBullets.forEach((b) => {
            ctx.beginPath();
            ctx.arc(b.x, b.y, 6, 0, Math.PI * 2);
            ctx.fillStyle = b.color || '#FDE047';
            ctx.fill();
          });

          // ALL liveTanks rendered simultaneously on both screens!
          allTanks.forEach((tank) => {
            if (!tank.isAlive) return;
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
            // Cannon barrel
            ctx.fillStyle = '#E2E8F0';
            ctx.fillRect(6, -5, 28, 10);
            ctx.beginPath();
            ctx.arc(0, 0, 11, 0, Math.PI * 2);
            ctx.fillStyle = '#0F172A';
            ctx.fill();
            ctx.restore();

            // Name & HP bar above tank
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

          // Minimap river
          ctx.fillStyle = 'rgba(14, 165, 233, 0.45)';
          ctx.fillRect(mmX, mmY + (572 / ARENA_H) * mmH, mmW, 7);

          // Minimap enemy dots
          enemyBotsRef.current.forEach((eb) => {
            if (!eb.alive) return;
            ctx.beginPath();
            ctx.arc(mmX + (eb.x / ARENA_W) * mmW, mmY + (eb.y / ARENA_H) * mmH, 3.5, 0, Math.PI * 2);
            ctx.fillStyle = '#EF4444';
            ctx.fill();
          });

          // Minimap ALL liveTanks dots
          allTanks.forEach((tank) => {
            if (!tank.isAlive) return;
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
          myHp: me.hp,
          myKills: me.kills,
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
  const expectedTanksCount = Math.max(2, room.seats.length);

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
    <div className="space-y-3">
      {/* Live Sync & Combat Telemetry Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 rounded-2xl bg-slate-900 text-white border border-slate-800">
        <div className="flex items-center gap-3 text-xs font-bold">
          <span className="inline-flex items-center gap-1.5 text-emerald-400">
            <span className="w-2 h-2 rounded-full bg-emerald-400" />
            Live Sync: {activeTanksCount}/{expectedTanksCount} Tanks Active
          </span>
          <span className="text-slate-500">·</span>
          <span className="font-mono tabular-nums text-cyan-300">
            HP: {hudState.myHp}/100
          </span>
          <span className="text-slate-500">·</span>
          <span className="font-mono tabular-nums text-amber-300">
            KOs: {hudState.myKills}/{KILL_TARGET}
          </span>
        </div>

        <div className="flex items-center gap-3 text-[11px] font-semibold text-slate-300">
          {hudState.shieldLeftSec > 0 && (
            <span className="inline-flex items-center gap-1 text-sky-300">
              <Shield className="w-3.5 h-3.5" /> Shield {hudState.shieldLeftSec}s
            </span>
          )}
          {hudState.rapidLeftSec > 0 && (
            <span className="inline-flex items-center gap-1 text-rose-300">
              <Flame className="w-3.5 h-3.5" /> Rapid {hudState.rapidLeftSec}s
            </span>
          )}
          {hudState.speedLeftSec > 0 && (
            <span className="inline-flex items-center gap-1 text-emerald-300">
              <Gauge className="w-3.5 h-3.5" /> Speed {hudState.speedLeftSec}s
            </span>
          )}
          <span className="hidden sm:inline text-slate-400">WASD / Arrows + Space</span>
        </div>
      </div>

      {/* Main Arena Viewport */}
      <div className="relative rounded-3xl overflow-hidden border border-slate-800 bg-slate-950 shadow-xl">
        <canvas
          ref={canvasRef}
          width={ARENA_W}
          height={ARENA_H}
          className="w-full h-auto block select-none touch-none"
        />

        {room.status === 'finished' && (
          <div className="absolute inset-0 bg-slate-950/75 flex items-center justify-center p-4">
            <div className="bg-slate-900 border border-slate-700 rounded-3xl p-6 text-center max-w-sm space-y-2 shadow-2xl">
              <Trophy className="w-10 h-10 text-amber-400 mx-auto" />
              <h4 className="text-lg font-black text-white">
                {room.winnerUid === actor.uid ? 'Victory! Tank Champion!' : 'Match Complete'}
              </h4>
              <p className="text-xs text-slate-300">{room.lastActionText}</p>
            </div>
          </div>
        )}
      </div>

      {/* Scoreboard Row */}
      <div className="grid grid-cols-2 gap-2.5">
        {room.seats.slice(0, 2).map((seat, idx) => {
          const t = hudState.tanksList.find((item) => item.uid === seat.uid) || room.liveTanks?.[seat.uid];
          const isMe = seat.uid === actor.uid;
          return (
            <div
              key={seat.uid}
              className={`px-3.5 py-2.5 rounded-2xl border flex items-center justify-between gap-2 ${
                isMe
                  ? 'bg-cyan-950/20 border-cyan-500/40 dark:bg-cyan-950/40'
                  : 'bg-amber-950/15 border-amber-500/30 dark:bg-amber-950/30'
              }`}
            >
              <div className="min-w-0">
                <p className="text-xs font-bold text-slate-900 dark:text-white truncate">
                  {idx === 0 ? 'P1 South (Cyan)' : 'P2 North (Gold)'} · {seat.name}
                </p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                  HP {t?.hp ?? 100}/100 · {t?.kills ?? 0} KOs
                </p>
              </div>
              <span className="text-sm font-black font-mono tabular-nums text-slate-900 dark:text-white">
                {t?.score ?? room.scores?.[seat.uid] ?? 0}
              </span>
            </div>
          );
        })}
      </div>

      {/* Responsive Touch Controls (Joystick + Fire Button) */}
      <div className="flex items-center justify-between gap-4 px-2 py-1 select-none">
        <div
          className="relative w-28 h-28 rounded-full bg-slate-900/90 border border-slate-700 flex items-center justify-center touch-none"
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
            className="w-11 h-11 rounded-full bg-cyan-500 shadow-lg border-2 border-white pointer-events-none"
            style={{ transform: `translate(${joyKnob.x}px, ${joyKnob.y}px)` }}
          />
        </div>

        <div className="text-center text-[11px] text-slate-500 dark:text-slate-400 max-w-[160px]">
          Drag joystick or press <strong className="text-slate-800 dark:text-slate-200">WASD</strong> to drive. First to {KILL_TARGET} KOs wins!
        </div>

        <button
          type="button"
          onPointerDown={() => fireWeapon(localTankRef.current, Date.now())}
          className="w-24 h-24 rounded-full bg-rose-600 hover:bg-rose-700 active:scale-95 text-white font-black text-xs shadow-xl border-4 border-rose-400/50 flex flex-col items-center justify-center gap-1 touch-none"
        >
          <Crosshair className="w-6 h-6" />
          <span>FIRE</span>
          <Zap className="w-3 h-3 opacity-75" />
        </button>
      </div>
    </div>
  );
};
