// @LOCKED-CORE: DO NOT MODIFY EXISTING LOGIC OR LAYOUT
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Turbo Racing — Live 2-Player & AI Circuit Sprint
 * - Syncs `liveRacers.{uid}` in `game_rooms/{roomCode}` every 80ms
 * - P1 (Host, Cyan) & P2 (Opponent/Bot, Gold) race side-by-side on a 7,500m track
 * - Features progressive 1,500m checkpoints, moving AI traffic vehicles, Nitro Boosts,
 *   collision slowdown with 1s post-hit invulnerability blink, touch buttons, and keyboard A/D + Space/W
 */

import React, { useEffect, useRef, useState } from 'react';
import { Gauge, Zap, ArrowLeft, ArrowRight, Trophy } from 'lucide-react';
import { soundFx } from '../../utils/soundFx';
import { BOT_UID, GameRoomDoc, GamingActor, RacingRacerState } from '../types';
import { createRacerSpawn, syncRacingLiveFrame } from '../roomService';

const TRACK_GOAL = 7500;
const CHECKPOINT_INTERVAL = 1500;
const ROAD_W = 800;
const ROAD_H = 480;
const SYNC_INTERVAL_MS = 80;
const LANE_CENTERS = [-0.68, 0, 0.68] as const;

interface TrackFeature {
  id: string;
  distance: number;
  laneX: number; // -0.75..0.75
  kind: 'barrier' | 'nitro';
}

type TrafficKind = 'sedan' | 'suv' | 'truck';

interface TrafficVehicle {
  id: string;
  kind: TrafficKind;
  distance: number;
  laneX: number;
  laneIndex: 0 | 1 | 2;
  speed: number;
  baseSpeed: number;
  color: string;
}

interface SparkParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  color: string;
}

interface RacerEffectState {
  slowUntil: number;
  invulnUntil: number;
}

const TRAFFIC_PALETTES: Record<TrafficKind, { colors: string[]; minSpeed: number; maxSpeed: number }> = {
  sedan: {
    colors: ['#10B981', '#8B5CF6', '#EC4899', '#94A3B8', '#3B82F6'],
    minSpeed: 112,
    maxSpeed: 134,
  },
  suv: {
    colors: ['#14B8A6', '#F97316', '#6366F1', '#64748B'],
    minSpeed: 94,
    maxSpeed: 114,
  },
  truck: {
    colors: ['#EAB308', '#EF4444', '#0EA5E9', '#CBD5E1'],
    minSpeed: 74,
    maxSpeed: 90,
  },
};

function laneIndexFromX(laneX: number): 0 | 1 | 2 {
  if (laneX < -0.25) return 0;
  if (laneX > 0.25) return 2;
  return 1;
}

function createRng(seed: number): () => number {
  let s = seed || 48291;
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
}

function buildDeterministicTrack(seed: number): TrackFeature[] {
  const features: TrackFeature[] = [];
  const nextRand = createRng(seed);
  for (let d = 220; d < TRACK_GOAL - 140; d += 155) {
    // Leave clean air around 1,500m checkpoint arches
    const modCheckpoint = d % CHECKPOINT_INTERVAL;
    if (modCheckpoint < 60 || modCheckpoint > CHECKPOINT_INTERVAL - 60) {
      continue;
    }
    const laneIdx = Math.floor(nextRand() * 3) as 0 | 1 | 2;
    const jitter = (nextRand() - 0.5) * 0.08;
    const laneX = Number((LANE_CENTERS[laneIdx] + jitter).toFixed(2));
    features.push({
      id: `tf_${d}`,
      distance: d,
      laneX,
      kind: nextRand() < 0.42 ? 'nitro' : 'barrier',
    });
  }
  return features;
}

function isLaneSafeForTraffic(
  dist: number,
  laneIdx: 0 | 1 | 2,
  traffic: TrafficVehicle[],
  features: TrackFeature[],
  ignoreId?: string
): boolean {
  const occupied = new Set<number>();
  for (const t of traffic) {
    if (t.id === ignoreId) continue;
    if (Math.abs(t.distance - dist) < 120) {
      if (t.laneIndex === laneIdx) return false;
      occupied.add(t.laneIndex);
    }
  }
  for (const f of features) {
    if (f.kind === 'barrier' && Math.abs(f.distance - dist) < 115) {
      const fLane = laneIndexFromX(f.laneX);
      if (fLane === laneIdx) return false;
      occupied.add(fLane);
    }
  }
  // Ensure at least 1 full overtaking lane stays open (max 2 occupied lanes incl. this one)
  occupied.add(laneIdx);
  return occupied.size <= 2;
}

function findSafeTrafficSlot(
  startDist: number,
  preferredLane: 0 | 1 | 2,
  traffic: TrafficVehicle[],
  features: TrackFeature[],
  ignoreId?: string
): { distance: number; laneIndex: 0 | 1 | 2 } | null {
  for (let step = 0; step < 12; step++) {
    const candidateDist = startDist + step * 115;
    if (candidateDist >= TRACK_GOAL - 160) return null;
    for (let offset = 0; offset < 3; offset++) {
      const laneIdx = ((preferredLane + offset) % 3) as 0 | 1 | 2;
      if (isLaneSafeForTraffic(candidateDist, laneIdx, traffic, features, ignoreId)) {
        return { distance: candidateDist, laneIndex: laneIdx };
      }
    }
  }
  return null;
}

function buildInitialTraffic(seed: number, features: TrackFeature[]): TrafficVehicle[] {
  const nextRand = createRng(seed + 9173);
  const kinds: TrafficKind[] = ['sedan', 'suv', 'truck'];
  const list: TrafficVehicle[] = [];

  for (let i = 0; i < 14; i++) {
    const kind = kinds[Math.floor(nextRand() * kinds.length)];
    const spec = TRAFFIC_PALETTES[kind];
    const baseSpeed = Math.round(
      spec.minSpeed + nextRand() * (spec.maxSpeed - spec.minSpeed)
    );
    const color = spec.colors[Math.floor(nextRand() * spec.colors.length)];
    const preferredLane = Math.floor(nextRand() * 3) as 0 | 1 | 2;
    const rawDist = 290 + i * 115 + Math.round(nextRand() * 45);
    const slot = findSafeTrafficSlot(rawDist, preferredLane, list, features);
    if (!slot) continue;
    list.push({
      id: `tv_${i}`,
      kind,
      distance: slot.distance,
      laneIndex: slot.laneIndex,
      laneX: LANE_CENTERS[slot.laneIndex],
      speed: baseSpeed,
      baseSpeed,
      color,
    });
  }
  return list;
}

function getSectorTheme(distance: number): {
  label: string;
  shoulderBg: string;
  treeColor: string;
  postGlow: string;
} {
  const sector = Math.min(4, Math.floor(Math.max(0, distance) / CHECKPOINT_INTERVAL));
  switch (sector) {
    case 0:
      return { label: 'SECTOR 1', shoulderBg: '#0F172A', treeColor: '#065F46', postGlow: '#38BDF8' };
    case 1:
      return { label: 'SECTOR 2', shoulderBg: '#131629', treeColor: '#0F766E', postGlow: '#F59E0B' };
    case 2:
      return { label: 'SECTOR 3', shoulderBg: '#14112B', treeColor: '#1D4ED8', postGlow: '#22D3EE' };
    case 3:
      return { label: 'SECTOR 4', shoulderBg: '#1B1028', treeColor: '#7E22CE', postGlow: '#F472B6' };
    default:
      return { label: 'FINAL LAP', shoulderBg: '#1E1118', treeColor: '#991B1B', postGlow: '#FACC15' };
  }
}

interface RacingArenaProps {
  room: GameRoomDoc;
  actor: GamingActor;
  onMatchFinish: (outcome: 'win' | 'loss' | 'draw', summary: string, points: number) => void;
}

export const RacingArena: React.FC<RacingArenaProps> = ({
  room,
  actor,
  onMatchFinish,
}) => {
  const arenaRootRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const roomRef = useRef<GameRoomDoc>(room);
  roomRef.current = room;

  const isHost = room.hostUid === actor.uid;
  const myRole: 'P1' | 'P2' = room.seats[0]?.uid === actor.uid ? 'P1' : 'P2';
  const trackSeed = Number(room.boardState?.startedAtMs || 7731) % 99991;
  const trackRef = useRef<TrackFeature[]>(buildDeterministicTrack(trackSeed));
  const trafficRef = useRef<TrafficVehicle[]>(buildInitialTraffic(trackSeed, trackRef.current));

  const localRacerRef = useRef<RacingRacerState>(
    room.liveRacers?.[actor.uid] || createRacerSpawn(actor.uid, actor.name, myRole)
  );
  const botRacerRef = useRef<RacingRacerState>(
    room.liveRacers?.[BOT_UID] || createRacerSpawn(BOT_UID, room.seats[1]?.name || 'JIT AI Rival', 'P2')
  );
  const remoteRacersRef = useRef<Record<string, RacingRacerState>>(room.liveRacers || {});
  const smoothedRemoteRacersRef = useRef<Record<string, RacingRacerState>>({});

  const controlsRef = useRef<{ left: boolean; right: boolean; boost: boolean }>({
    left: false,
    right: false,
    boost: false,
  });
  const hitCooldownRef = useRef<Record<string, number>>({});
  const racerEffectsRef = useRef<Record<string, RacerEffectState>>({});
  const shakeUntilRef = useRef<number>(0);
  const sparksRef = useRef<SparkParticle[]>([]);
  const finishReportedRef = useRef<boolean>(false);

  const [hudRacers, setHudRacers] = useState<RacingRacerState[]>(
    Object.values(room.liveRacers || {})
  );

  // Auto-focus Racing Arena on match start
  useEffect(() => {
    const t = window.setTimeout(() => {
      arenaRootRef.current?.focus({ preventScroll: true });
    }, 40);
    return () => window.clearTimeout(t);
  }, [room.roomCode, room.status]);

  // Reset on rematch
  useEffect(() => {
    finishReportedRef.current = false;
    const features = buildDeterministicTrack(trackSeed);
    trackRef.current = features;
    trafficRef.current = buildInitialTraffic(trackSeed, features);
    localRacerRef.current = createRacerSpawn(actor.uid, actor.name, myRole);
    botRacerRef.current = createRacerSpawn(BOT_UID, room.seats[1]?.name || 'JIT AI Rival', 'P2');
    hitCooldownRef.current = {};
    racerEffectsRef.current = {};
    shakeUntilRef.current = 0;
    sparksRef.current = [];
  }, [trackSeed, actor.uid, actor.name, myRole]);

  useEffect(() => {
    if (room.liveRacers) {
      remoteRacersRef.current = room.liveRacers;
      Object.entries(room.liveRacers).forEach(([uid, r]) => {
        if (!r || uid === actor.uid) return;
        if (!smoothedRemoteRacersRef.current[uid]) {
          smoothedRemoteRacersRef.current[uid] = { ...r };
        }
      });
    }
    if (room.status === 'finished' && room.winnerUid && !finishReportedRef.current) {
      finishReportedRef.current = true;
      const won = room.winnerUid === actor.uid;
      const winName =
        room.seats.find((s) => s.uid === room.winnerUid)?.name ||
        room.liveRacers?.[room.winnerUid]?.name ||
        'Winner';
      onMatchFinish(
        won ? 'win' : 'loss',
        won ? '1st Place Finish (7,500m)' : `${winName} crossed Finish Line first`,
        won ? 55 : 15
      );
    }
  }, [room, actor.uid, onMatchFinish]);

  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      const k = e.key.toLowerCase();
      if (k === 'a' || k === 'arrowleft') controlsRef.current.left = true;
      if (k === 'd' || k === 'arrowright') controlsRef.current.right = true;
      if (k === 'w' || k === 'arrowup' || e.key === ' ') {
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag !== 'INPUT' && tag !== 'TEXTAREA') e.preventDefault();
        controlsRef.current.boost = true;
      }
    };
    const up = (e: KeyboardEvent) => {
      const k = e.key.toLowerCase();
      if (k === 'a' || k === 'arrowleft') controlsRef.current.left = false;
      if (k === 'd' || k === 'arrowright') controlsRef.current.right = false;
      if (k === 'w' || k === 'arrowup' || e.key === ' ') controlsRef.current.boost = false;
    };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
    };
  }, []);

  // Periodic 80ms Firestore Sync
  useEffect(() => {
    if (room.status === 'finished') return;
    const interval = window.setInterval(() => {
      const liveRoom = roomRef.current;
      if (!liveRoom || liveRoom.status === 'finished') return;
      const me = localRacerRef.current;
      const bot = botRacerRef.current;
      const winnerUid =
        me.finished
          ? actor.uid
          : liveRoom.isBotMatch && bot.finished
          ? BOT_UID
          : null;

      void syncRacingLiveFrame({
        roomCode: liveRoom.roomCode,
        uid: actor.uid,
        racer: me,
        winnerUid,
      });

      if (isHost && liveRoom.isBotMatch) {
        void syncRacingLiveFrame({
          roomCode: liveRoom.roomCode,
          uid: BOT_UID,
          racer: bot,
          winnerUid,
        });
      }
    }, SYNC_INTERVAL_MS);

    return () => window.clearInterval(interval);
  }, [room.roomCode, room.status, actor.uid, isHost]);

  // 60FPS Race Simulation & Renderer
  useEffect(() => {
    let rafId = 0;
    let lastPerf = performance.now();
    let lastHud = 0;

    const getRacerEffect = (uid: string): RacerEffectState => {
      if (!racerEffectsRef.current[uid]) {
        racerEffectsRef.current[uid] = { slowUntil: 0, invulnUntil: 0 };
      }
      return racerEffectsRef.current[uid];
    };

    const spawnCollisionSparks = (laneX: number, relDist: number) => {
      const roadLeft = 140;
      const roadWidth = ROAD_W - 280;
      const cx = roadLeft + roadWidth / 2 + laneX * (roadWidth * 0.44);
      const cy = ROAD_H - 95 - relDist * 1.4;
      const colors = ['#F59E0B', '#EF4444', '#FEF08A', '#FFFFFF'];
      for (let i = 0; i < 14; i++) {
        const angle = (Math.PI * 2 * i) / 14 + (Math.random() - 0.5) * 0.35;
        const speed = 75 + Math.random() * 145;
        sparksRef.current.push({
          x: cx,
          y: cy,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed,
          life: 0.42,
          maxLife: 0.42,
          color: colors[i % colors.length],
        });
      }
    };

    const applyCollisionSlowdown = (
      r: RacingRacerState,
      nowMs: number,
      isSelf: boolean,
      relDist: number
    ) => {
      const fx = getRacerEffect(r.uid);
      if (nowMs < fx.invulnUntil) return;
      fx.slowUntil = nowMs + 1200;
      fx.invulnUntil = nowMs + 1000;
      r.speed = Math.max(68, Math.min(82, r.speed * 0.45));
      if (isSelf) {
        shakeUntilRef.current = nowMs + 360;
        spawnCollisionSparks(r.laneX, relDist);
        soundFx.playError();
      }
    };

    const updateTrafficSimulation = (dt: number, anchorDist: number, botDist: number) => {
      const traffic = trafficRef.current;
      const features = trackRef.current;
      const roadLeft = anchorDist;
      const minPackDist = Math.min(roadLeft, botDist);

      for (const veh of traffic) {
        // Keep safe spacing behind slower vehicles in same lane
        let targetVehSpeed = veh.baseSpeed;
        for (const other of traffic) {
          if (other.id === veh.id || other.laneIndex !== veh.laneIndex) continue;
          const gap = other.distance - veh.distance;
          if (gap > 0 && gap < 86) {
            targetVehSpeed = Math.min(targetVehSpeed, other.speed);
            if (gap < 54) {
              veh.distance = other.distance - 54;
            }
          }
        }
        veh.speed += (targetVehSpeed - veh.speed) * Math.min(1, dt * 4);
        veh.distance += veh.speed * dt;
      }

      // Recycle vehicles that fall behind the pack ahead into guaranteed open overtaking slots
      for (let i = 0; i < traffic.length; i++) {
        const veh = traffic[i];
        if (veh.distance < minPackDist - 220 && anchorDist < TRACK_GOAL - 260) {
          const spawnBase = anchorDist + 780 + (i % 5) * 115;
          const preferredLane = ((veh.laneIndex + i + 1) % 3) as 0 | 1 | 2;
          const slot = findSafeTrafficSlot(spawnBase, preferredLane, traffic, features, veh.id);
          if (slot) {
            veh.distance = slot.distance;
            veh.laneIndex = slot.laneIndex;
            veh.laneX = LANE_CENTERS[slot.laneIndex];
            veh.speed = veh.baseSpeed;
          } else {
            veh.distance = TRACK_GOAL + 500; // Park harmlessly past finish
          }
        }
      }
    };

    const updateRacerPhysics = (
      r: RacingRacerState,
      steer: number,
      boosting: boolean,
      dt: number,
      nowMs: number,
      isSelf: boolean
    ) => {
      if (r.finished) return;
      const fx = getRacerEffect(r.uid);
      r.laneX = Math.max(-0.85, Math.min(0.85, r.laneX + steer * 1.65 * dt));

      const isSlowed = nowMs < fx.slowUntil;
      const usingBoost = !isSlowed && boosting && r.nitro > 4;
      if (usingBoost) {
        r.nitro = Math.max(0, r.nitro - 32 * dt);
      } else {
        r.nitro = Math.min(100, r.nitro + 8 * dt);
      }
      const targetSpeed = isSlowed ? 76 : usingBoost ? 280 : 185;
      const accelRate = isSlowed ? 12 : 4;
      r.speed += (targetSpeed - r.speed) * Math.min(1, dt * accelRate);

      // Barriers & Nitro pickups
      for (const feat of trackRef.current) {
        if (Math.abs(feat.distance - r.distance) < 22 && Math.abs(feat.laneX - r.laneX) < 0.24) {
          const hitKey = `${r.uid}_${feat.id}`;
          if ((hitCooldownRef.current[hitKey] || 0) > nowMs) continue;
          hitCooldownRef.current[hitKey] = nowMs + 1500;
          if (feat.kind === 'nitro') {
            r.nitro = Math.min(100, r.nitro + 38);
            if (!isSlowed) {
              r.speed = Math.min(310, r.speed + 65);
            }
            if (isSelf) soundFx.playWin();
          } else {
            applyCollisionSlowdown(r, nowMs, isSelf, feat.distance - localRacerRef.current.distance);
          }
        }
      }

      // AI Traffic collisions
      for (const veh of trafficRef.current) {
        const distWindow = veh.kind === 'truck' ? 34 : veh.kind === 'suv' ? 28 : 25;
        const laneWindow = veh.kind === 'truck' ? 0.27 : 0.24;
        if (
          Math.abs(veh.distance - r.distance) < distWindow &&
          Math.abs(veh.laneX - r.laneX) < laneWindow
        ) {
          applyCollisionSlowdown(r, nowMs, isSelf, 0);
          break;
        }
      }

      r.distance += r.speed * dt;
      r.x = Math.round(ROAD_W / 2 + r.laneX * ((ROAD_W - 280) * 0.44));
      r.lane = laneIndexFromX(r.laneX);
      r.lap = 1;
      if (r.distance >= TRACK_GOAL) {
        r.distance = TRACK_GOAL;
        r.finished = true;
        r.finishTimeMs = nowMs;
      }
    };

    const drawTrafficVehicle = (
      ctx: CanvasRenderingContext2D,
      vx: number,
      vy: number,
      veh: TrafficVehicle
    ) => {
      ctx.save();
      ctx.translate(vx, vy);

      const dims =
        veh.kind === 'truck'
          ? { w: 36, h: 66, r: 6 }
          : veh.kind === 'suv'
          ? { w: 32, h: 52, r: 7 }
          : { w: 28, h: 44, r: 8 };
      const hw = dims.w / 2;
      const hh = dims.h / 2;

      // Headlight beam cones ahead (upward)
      const beamGrad = ctx.createLinearGradient(0, -hh, 0, -hh - 36);
      beamGrad.addColorStop(0, 'rgba(254, 249, 195, 0.32)');
      beamGrad.addColorStop(1, 'rgba(254, 249, 195, 0)');
      ctx.fillStyle = beamGrad;
      ctx.beginPath();
      ctx.moveTo(-hw + 4, -hh);
      ctx.lineTo(-hw - 7, -hh - 36);
      ctx.lineTo(hw + 7, -hh - 36);
      ctx.lineTo(hw - 4, -hh);
      ctx.closePath();
      ctx.fill();

      // Tires
      ctx.fillStyle = '#020617';
      ctx.fillRect(-hw - 3, -hh + 6, 4, 10);
      ctx.fillRect(hw - 1, -hh + 6, 4, 10);
      ctx.fillRect(-hw - 3, hh - 16, 4, 10);
      ctx.fillRect(hw - 1, hh - 16, 4, 10);

      if (veh.kind === 'truck') {
        // Cargo bed
        ctx.fillStyle = '#E2E8F0';
        ctx.beginPath();
        ctx.roundRect(-hw, -hh + 18, dims.w, dims.h - 18, 4);
        ctx.fill();
        ctx.strokeStyle = '#64748B';
        ctx.lineWidth = 1.5;
        ctx.stroke();

        // Truck cab
        ctx.fillStyle = veh.color;
        ctx.beginPath();
        ctx.roundRect(-hw + 2, -hh, dims.w - 4, 21, 5);
        ctx.fill();
        // Cab windshield
        ctx.fillStyle = '#0F172A';
        ctx.fillRect(-hw + 5, -hh + 4, dims.w - 10, 7);
      } else {
        // Sedan / SUV body
        ctx.fillStyle = veh.color;
        ctx.beginPath();
        ctx.roundRect(-hw, -hh, dims.w, dims.h, dims.r);
        ctx.fill();
        ctx.strokeStyle = 'rgba(255,255,255,0.65)';
        ctx.lineWidth = 1.5;
        ctx.stroke();

        // Windshield & rear glass
        ctx.fillStyle = '#0F172A';
        ctx.fillRect(-hw + 4, -hh + 9, dims.w - 8, 10);
        ctx.fillRect(-hw + 5, hh - 14, dims.w - 10, 7);

        if (veh.kind === 'suv') {
          ctx.strokeStyle = 'rgba(15,23,42,0.55)';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(-hw + 6, -hh + 21);
          ctx.lineTo(-hw + 6, hh - 16);
          ctx.moveTo(hw - 6, -hh + 21);
          ctx.lineTo(hw - 6, hh - 16);
          ctx.stroke();
        }
      }

      // Headlights
      ctx.fillStyle = '#FEF08A';
      ctx.fillRect(-hw + 3, -hh - 1, 6, 3);
      ctx.fillRect(hw - 9, -hh - 1, 6, 3);

      // Taillights
      ctx.fillStyle = '#EF4444';
      ctx.fillRect(-hw + 3, hh - 2, 7, 3);
      ctx.fillRect(hw - 10, hh - 2, 7, 3);

      ctx.restore();
    };

    const drawCar = (
      ctx: CanvasRenderingContext2D,
      cx: number,
      cy: number,
      color: string,
      label: string,
      isBoosting: boolean,
      isSlowed: boolean,
      isInvuln: boolean,
      nowMs: number
    ) => {
      ctx.save();
      ctx.translate(cx, cy);
      if (isInvuln && Math.floor(nowMs / 85) % 2 === 0) {
        ctx.globalAlpha = 0.38;
      }
      if (isBoosting && !isSlowed) {
        ctx.fillStyle = '#F59E0B';
        ctx.beginPath();
        ctx.moveTo(-8, 22);
        ctx.lineTo(0, 42);
        ctx.lineTo(8, 22);
        ctx.fill();
      }
      // Tires
      ctx.fillStyle = '#0F172A';
      ctx.fillRect(-19, -18, 5, 11);
      ctx.fillRect(14, -18, 5, 11);
      ctx.fillRect(-19, 8, 5, 11);
      ctx.fillRect(14, 8, 5, 11);
      // Chassis
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.roundRect(-15, -24, 30, 48, 8);
      ctx.fill();
      ctx.strokeStyle = isSlowed ? '#EF4444' : '#FFFFFF';
      ctx.lineWidth = isSlowed ? 3 : 2;
      ctx.stroke();
      // Windshield
      ctx.fillStyle = '#0F172A';
      ctx.fillRect(-10, -10, 20, 12);
      // Nameplate
      ctx.globalAlpha = 1;
      ctx.fillStyle = '#FFFFFF';
      ctx.font = 'bold 12px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(label, 0, -30);

      if (isSlowed) {
        ctx.fillStyle = '#DC2626';
        ctx.beginPath();
        ctx.roundRect(-34, -56, 68, 18, 6);
        ctx.fill();
        ctx.fillStyle = '#FFFFFF';
        ctx.font = 'bold 10px sans-serif';
        ctx.fillText('SLOWED!', 0, -44);
      }
      ctx.restore();
    };

    const frame = (nowPerf: number) => {
      const dt = Math.min(0.05, (nowPerf - lastPerf) / 1000);
      lastPerf = nowPerf;
      const nowMs = Date.now();
      const liveRoom = roomRef.current;
      if (!liveRoom) {
        rafId = window.requestAnimationFrame(frame);
        return;
      }

      const me = localRacerRef.current;
      if (liveRoom.status !== 'finished') {
        const botDist =
          isHost && liveRoom.isBotMatch ? botRacerRef.current.distance : me.distance;
        updateTrafficSimulation(dt, me.distance, botDist);

        const steer = (controlsRef.current.right ? 1 : 0) - (controlsRef.current.left ? 1 : 0);
        updateRacerPhysics(me, steer, controlsRef.current.boost, dt, nowMs, true);

        if (isHost && liveRoom.isBotMatch) {
          const bot = botRacerRef.current;
          // Smart AI evaluates lane hazards (barriers + traffic cars) and clear Nitro pads
          const laneRisk = [0, 0, 0];
          const laneBonus = [0, 0, 0];
          for (const f of trackRef.current) {
            const ahead = f.distance - bot.distance;
            if (ahead > -10 && ahead < 165) {
              const li = laneIndexFromX(f.laneX);
              if (f.kind === 'barrier') {
                laneRisk[li] += 200 - ahead;
              } else {
                laneBonus[li] += 90;
              }
            }
          }
          for (const veh of trafficRef.current) {
            const ahead = veh.distance - bot.distance;
            if (ahead > -18 && ahead < 185) {
              laneRisk[veh.laneIndex] += 240 - ahead;
            }
          }
          const botLane = laneIndexFromX(bot.laneX);
          let bestLane: 0 | 1 | 2 = botLane;
          let bestScore = laneBonus[botLane] - laneRisk[botLane];
          ([0, 1, 2] as const).forEach((li) => {
            const score = laneBonus[li] - laneRisk[li] - (li === botLane ? 0 : 12);
            if (score > bestScore) {
              bestScore = score;
              bestLane = li;
            }
          });
          const targetLaneX = LANE_CENTERS[bestLane];
          const diff = targetLaneX - bot.laneX;
          const botSteer = Math.abs(diff) > 0.05 ? Math.sign(diff) * 0.92 : 0;
          const botMult =
            liveRoom.difficulty === 'hard' ? 1.04 : liveRoom.difficulty === 'easy' ? 0.86 : 0.95;
          updateRacerPhysics(bot, botSteer, bot.nitro > 45 && laneRisk[botLane] < 40, dt * botMult, nowMs, false);
        }
      }

      // Update spark particles
      if (sparksRef.current.length > 0) {
        sparksRef.current = sparksRef.current
          .map((p) => ({
            ...p,
            x: p.x + p.vx * dt,
            y: p.y + p.vy * dt,
            life: p.life - dt,
          }))
          .filter((p) => p.life > 0);
      }

      // Smooth 60fps interpolation for remote racers between Firestore snapshots
      const lerpAlpha = Math.min(1, dt * 10);
      const racersMap: Record<string, RacingRacerState> = {
        [actor.uid]: me,
      };
      Object.entries(remoteRacersRef.current).forEach(([uid, target]) => {
        if (!target || uid === actor.uid) return;
        if (isHost && liveRoom.isBotMatch && uid === BOT_UID) return;
        const prev = smoothedRemoteRacersRef.current[uid];
        if (!prev || Math.abs(target.distance - prev.distance) > 350) {
          smoothedRemoteRacersRef.current[uid] = { ...target };
        } else {
          smoothedRemoteRacersRef.current[uid] = {
            ...target,
            distance: prev.distance + (target.distance - prev.distance) * lerpAlpha,
            laneX: prev.laneX + (target.laneX - prev.laneX) * lerpAlpha,
            speed: prev.speed + (target.speed - prev.speed) * lerpAlpha,
          };
        }
        racersMap[uid] = smoothedRemoteRacersRef.current[uid];
      });
      if (isHost && liveRoom.isBotMatch) {
        racersMap[BOT_UID] = botRacerRef.current;
      }
      const racersList = Object.values(racersMap).filter(Boolean);

      const canvas = canvasRef.current;
      if (canvas) {
        const ctx = canvas.getContext('2d');
        if (ctx) {
          const theme = getSectorTheme(me.distance);
          ctx.save();

          if (nowMs < shakeUntilRef.current) {
            const mag = 5 * ((shakeUntilRef.current - nowMs) / 360);
            ctx.translate((Math.random() - 0.5) * mag * 2, (Math.random() - 0.5) * mag * 2);
          }

          ctx.fillStyle = theme.shoulderBg;
          ctx.fillRect(0, 0, ROAD_W, ROAD_H);

          // Progressive roadside trees & distance marker lights along shoulders
          const scrollOffset = (me.distance * 1.4) % 60;
          const sceneryScroll = (me.distance * 1.4) % 120;
          for (let y = -120; y < ROAD_H + 120; y += 120) {
            const sy = y + sceneryScroll;
            // Left & right stylized trees/shrubs
            ctx.fillStyle = theme.treeColor;
            ctx.beginPath();
            ctx.arc(54, sy, 20, 0, Math.PI * 2);
            ctx.arc(ROAD_W - 54, sy + 50, 20, 0, Math.PI * 2);
            ctx.fill();

            // Shoulder accent light posts
            ctx.fillStyle = theme.postGlow;
            ctx.fillRect(102, sy - 4, 8, 8);
            ctx.fillRect(ROAD_W - 110, sy + 46, 8, 8);
          }

          // Asphalt road surface (unchanged width & lanes)
          const roadLeft = 140;
          const roadWidth = ROAD_W - 280;
          ctx.fillStyle = '#1E293B';
          ctx.fillRect(roadLeft, 0, roadWidth, ROAD_H);

          // Curbs
          for (let y = -60; y < ROAD_H + 60; y += 30) {
            const stripe = Math.floor((y + scrollOffset) / 30) % 2 === 0;
            ctx.fillStyle = stripe ? '#EF4444' : '#F8FAFC';
            ctx.fillRect(roadLeft - 14, y + (scrollOffset % 30), 14, 30);
            ctx.fillRect(roadLeft + roadWidth, y + (scrollOffset % 30), 14, 30);
          }

          // Lane dashed dividers
          ctx.strokeStyle = 'rgba(248, 250, 252, 0.35)';
          ctx.lineWidth = 4;
          ctx.setLineDash([28, 28]);
          ctx.lineDashOffset = -me.distance * 1.4;
          [roadLeft + roadWidth * 0.33, roadLeft + roadWidth * 0.66].forEach((lx) => {
            ctx.beginPath();
            ctx.moveTo(lx, 0);
            ctx.lineTo(lx, ROAD_H);
            ctx.stroke();
          });
          ctx.setLineDash([]);

          // 1,500m Checkpoint Milestone Lines & Shoulder Signs
          for (let cp = CHECKPOINT_INTERVAL; cp < TRACK_GOAL; cp += CHECKPOINT_INTERVAL) {
            const cpRelY = ROAD_H - 95 - (cp - me.distance) * 1.4;
            if (cpRelY < -50 || cpRelY > ROAD_H + 50) continue;
            ctx.fillStyle = 'rgba(56, 189, 248, 0.28)';
            ctx.fillRect(roadLeft, cpRelY - 6, roadWidth, 12);
            ctx.strokeStyle = '#38BDF8';
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.moveTo(roadLeft, cpRelY);
            ctx.lineTo(roadLeft + roadWidth, cpRelY);
            ctx.stroke();

            ctx.fillStyle = '#020617';
            ctx.beginPath();
            ctx.roundRect(12, cpRelY - 14, 102, 28, 6);
            ctx.roundRect(ROAD_W - 114, cpRelY - 14, 102, 28, 6);
            ctx.fill();
            ctx.strokeStyle = '#38BDF8';
            ctx.lineWidth = 1.5;
            ctx.stroke();

            ctx.fillStyle = '#E0F2FE';
            ctx.font = 'bold 11px sans-serif';
            ctx.textAlign = 'center';
            ctx.fillText(`${cp}m CHECK`, 63, cpRelY + 4);
            ctx.fillText(`${cp}m CHECK`, ROAD_W - 63, cpRelY + 4);
          }

          // Finish line check when near goal (7,500m)
          const finishRelY = ROAD_H - 95 - (TRACK_GOAL - me.distance) * 1.4;
          if (finishRelY > -40 && finishRelY < ROAD_H + 40) {
            for (let cx = roadLeft; cx < roadLeft + roadWidth; cx += 26) {
              ctx.fillStyle = Math.floor(cx / 26) % 2 === 0 ? '#FFFFFF' : '#020617';
              ctx.fillRect(cx, finishRelY - 12, 26, 24);
            }
          }

          // Obstacles & Nitro Pads relative to local racer camera
          for (const feat of trackRef.current) {
            const relY = ROAD_H - 95 - (feat.distance - me.distance) * 1.4;
            if (relY < -40 || relY > ROAD_H + 40) continue;
            const fx = roadLeft + roadWidth / 2 + feat.laneX * (roadWidth * 0.44);
            if (feat.kind === 'nitro') {
              ctx.fillStyle = '#06B6D4';
              ctx.beginPath();
              ctx.arc(fx, relY, 16, 0, Math.PI * 2);
              ctx.fill();
              ctx.fillStyle = '#FFFFFF';
              ctx.font = 'bold 14px sans-serif';
              ctx.textAlign = 'center';
              ctx.fillText('⚡', fx, relY + 5);
            } else {
              ctx.fillStyle = '#DC2626';
              ctx.fillRect(fx - 26, relY - 10, 52, 20);
              ctx.strokeStyle = '#FCA5A5';
              ctx.lineWidth = 2;
              ctx.strokeRect(fx - 26, relY - 10, 52, 20);
            }
          }

          // Moving AI Traffic Vehicles
          for (const veh of trafficRef.current) {
            const relY = ROAD_H - 95 - (veh.distance - me.distance) * 1.4;
            if (relY < -70 || relY > ROAD_H + 70) continue;
            const vx = roadLeft + roadWidth / 2 + veh.laneX * (roadWidth * 0.44);
            drawTrafficVehicle(ctx, vx, relY, veh);
          }

          // Render ALL racers relative to camera
          racersList.forEach((r) => {
            const rx = roadLeft + roadWidth / 2 + r.laneX * (roadWidth * 0.44);
            const ry = ROAD_H - 95 - (r.distance - me.distance) * 1.4;
            if (ry >= -50 && ry <= ROAD_H + 60) {
              const fx = getRacerEffect(r.uid);
              const isSlowed = nowMs < fx.slowUntil || r.speed < 105;
              const isInvuln = nowMs < fx.invulnUntil;
              drawCar(
                ctx,
                rx,
                ry,
                r.color,
                `${r.role} ${r.name}`,
                r.uid === actor.uid ? controlsRef.current.boost && r.nitro > 4 : r.speed > 220,
                isSlowed,
                isInvuln,
                nowMs
              );
            }
          });

          // Impact spark particles
          for (const p of sparksRef.current) {
            ctx.globalAlpha = Math.max(0, p.life / p.maxLife);
            ctx.fillStyle = p.color;
            ctx.beginPath();
            ctx.arc(p.x, p.y, 3.2, 0, Math.PI * 2);
            ctx.fill();
          }
          ctx.globalAlpha = 1;

          ctx.restore();
        }
      }

      if (nowPerf - lastHud > 120) {
        lastHud = nowPerf;
        setHudRacers(racersList);
      }

      rafId = window.requestAnimationFrame(frame);
    };

    rafId = window.requestAnimationFrame(frame);
    return () => window.cancelAnimationFrame(rafId);
  }, [actor.uid, isHost]);

  const myRacer = hudRacers.find((r) => r.uid === actor.uid) || localRacerRef.current;

  return (
    <div
      ref={arenaRootRef}
      tabIndex={0}
      className="h-[calc(100dvh-130px)] min-h-[420px] flex flex-col gap-1.5 overflow-hidden outline-none select-none"
    >
      {/* Compact Telemetry + Live Track Progress */}
      <div className="shrink-0 space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 rounded-2xl bg-slate-900 text-white border border-slate-800 text-[11px] font-bold">
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1.5 text-sky-400">
              <Gauge className="w-3.5 h-3.5" />
              <span className="font-mono tabular-nums">{Math.round(myRacer.speed)} km/h</span>
            </span>
            <span className="text-slate-600">·</span>
            <span className="inline-flex items-center gap-1 text-amber-400 font-mono tabular-nums">
              <Zap className="w-3.5 h-3.5" /> Nitro {Math.round(myRacer.nitro)}%
            </span>
          </div>
          <span className="text-slate-300 font-mono tabular-nums">
            {Math.round(myRacer.distance)}m / {TRACK_GOAL}m
          </span>
        </div>

        <div className="grid grid-cols-2 gap-2 px-1">
          {room.seats.slice(0, 2).map((seat, idx) => {
            const r = hudRacers.find((x) => x.uid === seat.uid);
            const pct = Math.min(100, Math.round(((r?.distance || 0) / TRACK_GOAL) * 100));
            return (
              <div key={seat.uid} className="space-y-0.5">
                <div className="flex justify-between text-[11px] font-bold text-slate-700 dark:text-slate-300">
                  <span className="truncate">{idx === 0 ? 'P1 Cyan' : 'P2 Gold'} · {seat.name.split(' ')[0]}</span>
                  <span className="font-mono tabular-nums">{pct}%</span>
                </div>
                <div className="h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                  <div
                    className={`h-full transition-all duration-150 ${
                      idx === 0 ? 'bg-cyan-500' : 'bg-amber-500'
                    }`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Responsive Race Canvas */}
      <div className="relative flex-1 min-h-0 flex items-center justify-center rounded-2xl overflow-hidden border border-slate-800 bg-slate-950 shadow-inner">
        <canvas
          ref={canvasRef}
          width={ROAD_W}
          height={ROAD_H}
          className="max-w-full max-h-full w-auto h-auto aspect-[5/3] object-contain block select-none touch-none"
        />
        {room.status === 'finished' && (
          <div className="absolute inset-0 bg-slate-950/75 flex items-center justify-center p-4">
            <div className="bg-slate-900 border border-slate-700 rounded-3xl p-5 text-center max-w-sm space-y-2">
              <Trophy className="w-9 h-9 text-amber-400 mx-auto" />
              <h4 className="text-base font-black text-white">
                {room.winnerUid === actor.uid ? 'Checkered Flag! 1st Place!' : 'Race Finished'}
              </h4>
              <p className="text-xs text-slate-300">{room.lastActionText}</p>
            </div>
          </div>
        )}
      </div>

      {/* Touch & Desktop Controls */}
      <div className="shrink-0 grid grid-cols-3 gap-2 select-none">
        <button
          type="button"
          onPointerDown={() => (controlsRef.current.left = true)}
          onPointerUp={() => (controlsRef.current.left = false)}
          onPointerCancel={() => (controlsRef.current.left = false)}
          onPointerLeave={() => (controlsRef.current.left = false)}
          className="py-3 rounded-2xl bg-slate-900 hover:bg-slate-800 active:scale-95 text-white font-bold text-xs flex items-center justify-center gap-1.5 touch-none"
        >
          <ArrowLeft className="w-4 h-4" /> Left
        </button>
        <button
          type="button"
          onPointerDown={() => (controlsRef.current.boost = true)}
          onPointerUp={() => (controlsRef.current.boost = false)}
          onPointerCancel={() => (controlsRef.current.boost = false)}
          onPointerLeave={() => (controlsRef.current.boost = false)}
          className="py-3 rounded-2xl bg-amber-500 hover:bg-amber-600 active:scale-95 text-slate-950 font-black text-xs flex items-center justify-center gap-1.5 touch-none"
        >
          <Zap className="w-4 h-4 fill-slate-950" /> NITRO
        </button>
        <button
          type="button"
          onPointerDown={() => (controlsRef.current.right = true)}
          onPointerUp={() => (controlsRef.current.right = false)}
          onPointerCancel={() => (controlsRef.current.right = false)}
          onPointerLeave={() => (controlsRef.current.right = false)}
          className="py-3 rounded-2xl bg-slate-900 hover:bg-slate-800 active:scale-95 text-white font-bold text-xs flex items-center justify-center gap-1.5 touch-none"
        >
          Right <ArrowRight className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
};
