/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Turbo Racing — Live 2-Player & AI Circuit Sprint
 * - Syncs `liveRacers.{uid}` in `game_rooms/{roomCode}` every 80ms
 * - P1 (Host, Cyan) & P2 (Opponent/Bot, Gold) race side-by-side on a 3,000m track
 * - Features Nitro Boosts, road hazards, touch steering buttons, and keyboard A/D + Space/W
 */

import React, { useEffect, useRef, useState } from 'react';
import { Gauge, Zap, ArrowLeft, ArrowRight, Trophy } from 'lucide-react';
import { soundFx } from '../../utils/soundFx';
import { BOT_UID, GameRoomDoc, GamingActor, RacingRacerState } from '../types';
import { createRacerSpawn, syncRacingLiveFrame } from '../roomService';

const TRACK_GOAL = 3000;
const ROAD_W = 800;
const ROAD_H = 480;
const SYNC_INTERVAL_MS = 80;

interface TrackFeature {
  id: string;
  distance: number;
  laneX: number; // -0.75..0.75
  kind: 'barrier' | 'nitro';
}

function buildDeterministicTrack(seed: number): TrackFeature[] {
  const features: TrackFeature[] = [];
  let s = seed || 48291;
  const nextRand = () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
  for (let d = 220; d < TRACK_GOAL - 120; d += 145) {
    const laneX = Number(((nextRand() - 0.5) * 1.4).toFixed(2));
    features.push({
      id: `tf_${d}`,
      distance: d,
      laneX,
      kind: nextRand() < 0.42 ? 'nitro' : 'barrier',
    });
  }
  return features;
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

  const localRacerRef = useRef<RacingRacerState>(
    room.liveRacers?.[actor.uid] || createRacerSpawn(actor.uid, actor.name, myRole)
  );
  const botRacerRef = useRef<RacingRacerState>(
    room.liveRacers?.[BOT_UID] || createRacerSpawn(BOT_UID, room.seats[1]?.name || 'JIT AI Rival', 'P2')
  );
  const remoteRacersRef = useRef<Record<string, RacingRacerState>>(room.liveRacers || {});

  const controlsRef = useRef<{ left: boolean; right: boolean; boost: boolean }>({
    left: false,
    right: false,
    boost: false,
  });
  const hitCooldownRef = useRef<Record<string, number>>({});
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
    trackRef.current = buildDeterministicTrack(trackSeed);
    localRacerRef.current = createRacerSpawn(actor.uid, actor.name, myRole);
    botRacerRef.current = createRacerSpawn(BOT_UID, room.seats[1]?.name || 'JIT AI Rival', 'P2');
    hitCooldownRef.current = {};
  }, [trackSeed, actor.uid, actor.name, myRole]);

  useEffect(() => {
    if (room.liveRacers) remoteRacersRef.current = room.liveRacers;
    if (room.status === 'finished' && room.winnerUid && !finishReportedRef.current) {
      finishReportedRef.current = true;
      const won = room.winnerUid === actor.uid;
      const winName =
        room.seats.find((s) => s.uid === room.winnerUid)?.name ||
        room.liveRacers?.[room.winnerUid]?.name ||
        'Winner';
      onMatchFinish(
        won ? 'win' : 'loss',
        won ? '1st Place Finish (3,000m)' : `${winName} crossed Finish Line first`,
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

    const updateRacerPhysics = (
      r: RacingRacerState,
      steer: number,
      boosting: boolean,
      dt: number,
      nowMs: number,
      isSelf: boolean
    ) => {
      if (r.finished) return;
      r.laneX = Math.max(-0.85, Math.min(0.85, r.laneX + steer * 1.65 * dt));

      const usingBoost = boosting && r.nitro > 4;
      if (usingBoost) {
        r.nitro = Math.max(0, r.nitro - 32 * dt);
      } else {
        r.nitro = Math.min(100, r.nitro + 8 * dt);
      }
      const targetSpeed = usingBoost ? 280 : 185;
      r.speed += (targetSpeed - r.speed) * Math.min(1, dt * 4);

      for (const feat of trackRef.current) {
        if (Math.abs(feat.distance - r.distance) < 22 && Math.abs(feat.laneX - r.laneX) < 0.24) {
          const hitKey = `${r.uid}_${feat.id}`;
          if ((hitCooldownRef.current[hitKey] || 0) > nowMs) continue;
          hitCooldownRef.current[hitKey] = nowMs + 1500;
          if (feat.kind === 'nitro') {
            r.nitro = Math.min(100, r.nitro + 38);
            r.speed = Math.min(310, r.speed + 65);
            if (isSelf) soundFx.playWin();
          } else {
            r.speed = Math.max(70, r.speed * 0.48);
            if (isSelf) soundFx.playError();
          }
        }
      }

      r.distance += r.speed * dt;
      r.x = Math.round(ROAD_W / 2 + r.laneX * ((ROAD_W - 280) * 0.44));
      r.lane = r.laneX < -0.25 ? 0 : r.laneX > 0.25 ? 2 : 1;
      r.lap = 1;
      if (r.distance >= TRACK_GOAL) {
        r.distance = TRACK_GOAL;
        r.finished = true;
        r.finishTimeMs = nowMs;
      }
    };

    const drawCar = (
      ctx: CanvasRenderingContext2D,
      cx: number,
      cy: number,
      color: string,
      label: string,
      isBoosting: boolean
    ) => {
      ctx.save();
      ctx.translate(cx, cy);
      if (isBoosting) {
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
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 2;
      ctx.stroke();
      // Windshield
      ctx.fillStyle = '#0F172A';
      ctx.fillRect(-10, -10, 20, 12);
      // Nameplate
      ctx.fillStyle = '#FFFFFF';
      ctx.font = 'bold 12px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(label, 0, -30);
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
        const steer = (controlsRef.current.right ? 1 : 0) - (controlsRef.current.left ? 1 : 0);
        updateRacerPhysics(me, steer, controlsRef.current.boost, dt, nowMs, true);

        if (isHost && liveRoom.isBotMatch) {
          const bot = botRacerRef.current;
          // Smart AI steers toward Nitro pads and avoids nearby barriers
          const upcoming = trackRef.current.find(
            (f) => f.distance > bot.distance && f.distance - bot.distance < 150
          );
          let botSteer = 0;
          if (upcoming) {
            if (upcoming.kind === 'nitro') {
              botSteer = Math.sign(upcoming.laneX - bot.laneX) * 0.85;
            } else if (Math.abs(upcoming.laneX - bot.laneX) < 0.35) {
              botSteer = bot.laneX > upcoming.laneX ? 0.9 : -0.9;
            }
          }
          const botMult =
            liveRoom.difficulty === 'hard' ? 1.04 : liveRoom.difficulty === 'easy' ? 0.86 : 0.95;
          updateRacerPhysics(bot, botSteer, bot.nitro > 45, dt * botMult, nowMs, false);
        }
      }

      const racersMap: Record<string, RacingRacerState> = {
        ...remoteRacersRef.current,
        [actor.uid]: me,
      };
      if (isHost && liveRoom.isBotMatch) {
        racersMap[BOT_UID] = botRacerRef.current;
      }
      const racersList = Object.values(racersMap).filter(Boolean);

      const canvas = canvasRef.current;
      if (canvas) {
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.fillStyle = '#0F172A';
          ctx.fillRect(0, 0, ROAD_W, ROAD_H);

          // Asphalt road surface
          const roadLeft = 140;
          const roadWidth = ROAD_W - 280;
          ctx.fillStyle = '#1E293B';
          ctx.fillRect(roadLeft, 0, roadWidth, ROAD_H);

          // Curbs
          const scrollOffset = (me.distance * 1.4) % 60;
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

          // Finish line check when near goal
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

          // Render ALL racers relative to camera
          racersList.forEach((r) => {
            const rx = roadLeft + roadWidth / 2 + r.laneX * (roadWidth * 0.44);
            const ry = ROAD_H - 95 - (r.distance - me.distance) * 1.4;
            if (ry >= -50 && ry <= ROAD_H + 60) {
              drawCar(
                ctx,
                rx,
                ry,
                r.color,
                `${r.role} ${r.name}`,
                r.uid === actor.uid ? controlsRef.current.boost && r.nitro > 4 : r.speed > 220
              );
            }
          });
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
