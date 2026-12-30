// @LOCKED-CORE: DO NOT MODIFY EXISTING LOGIC OR LAYOUT
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Carrom Arena — 340x340 Wood-Frame Elastic Physics with True Real-Time Sync
 * - Canonical coordinates: P1 (Host) baseline y=282, P2 (Guest/Bot) baseline y=58
 * - Automatically rotates P2's canvas view & pointer input 180° so BOTH players shoot upward
 * - Throttles live striker sliding & drag-to-aim previews (90ms) via `syncLivePreview`
 * - Broadcasts exact shot parameters (`lastShot`) so BOTH clients animate the exact same shot
 * - Active shooter commits settled boardState & `shotId` atomically via `commitCarromShotResult`
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Crosshair, Trophy } from 'lucide-react';
import { soundFx } from '../../utils/soundFx';
import { CarromShotBroadcast, GameRoomDoc, GamingActor } from '../types';
import { broadcastCarromShot, syncLivePreview } from '../roomService';
import { commitCarromShotResult } from '../turnLogic';

interface CarromCoin {
  id: string;
  x: number;
  y: number;
  vx?: number;
  vy?: number;
  r: number;
  type: 'white' | 'black' | 'queen';
  pocketed: boolean;
}

interface SimBody {
  id: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  type: 'white' | 'black' | 'queen' | 'striker';
  pocketed: boolean;
}

interface CarromArenaProps {
  room: GameRoomDoc;
  actor: GamingActor;
  isMyTurn: boolean;
  turnSecondsLeft: number;
  onMatchFinish: (outcome: 'win' | 'loss' | 'draw', summary: string, points: number) => void;
}

const BOARD_SIZE = 340;
const P1_BASELINE_Y = 282;
const P2_BASELINE_Y = 58;
const PREVIEW_THROTTLE_MS = 90;
const POCKETS = [
  { x: 22, y: 22 },
  { x: 318, y: 22 },
  { x: 22, y: 318 },
  { x: 318, y: 318 },
];

export const CarromArena: React.FC<CarromArenaProps> = ({
  room,
  actor,
  isMyTurn,
  turnSecondsLeft,
  onMatchFinish,
}) => {
  const bs = room.boardState || {};
  const coins: CarromCoin[] = Array.isArray(bs.coins) ? bs.coins : [];
  const log: string[] = Array.isArray(bs.log) ? bs.log : [];
  const roomPhase = room.phase || (room.status === 'playing' ? 'playing' : 'waiting');
  const activeSeat = room.seats.find((s) => s.uid === room.currentTurnUid) || room.seats[room.currentTurnIndex];

  const mySeatIdx = Math.max(0, room.seats.findIndex((s) => s.uid === actor.uid));
  const isFlippedView = mySeatIdx === 1; // P2 sees board rotated 180° so their baseline is always at bottom
  const myBaselineY = isFlippedView ? P2_BASELINE_Y : P1_BASELINE_Y;
  const activeIsP2 = activeSeat ? room.seats.findIndex((s) => s.uid === activeSeat.uid) === 1 : false;
  const activeBaselineY = activeIsP2 ? P2_BASELINE_Y : P1_BASELINE_Y;

  // Slider operates in the local player's screen coordinate (left 72 -> right 268)
  const [sliderViewX, setSliderViewX] = useState(170);
  const [aimTargetCanonical, setAimTargetCanonical] = useState<{ x: number; y: number } | null>(null);
  const [isSimulating, setIsSimulating] = useState(false);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const simBodiesRef = useRef<SimBody[] | null>(null);
  const rafRef = useRef<number | null>(null);
  const remoteLerpRafRef = useRef<number | null>(null);
  const dragStartRef = useRef<{ x: number; y: number } | null>(null);
  const lastPreviewSentAtRef = useRef<number>(0);
  const lastAnimatedShotIdRef = useRef<string>(room.lastShot?.shotId || '');
  const isSimulatingRef = useRef(false);
  const coinsRef = useRef<CarromCoin[]>(coins);
  coinsRef.current = coins;

  // Smoothed remote striker state (canonical coordinates)
  const remoteStrikerDisplayRef = useRef<{
    x: number;
    y: number;
    aimX: number | null;
    aimY: number | null;
  }>({
    x: 170,
    y: activeBaselineY,
    aimX: null,
    aimY: null,
  });

  const canShoot =
    isMyTurn && room.status === 'playing' && roomPhase === 'playing' && !isSimulating;

  // Canonical X for local player's striker
  const myStrikerCanonicalX = isFlippedView ? BOARD_SIZE - sliderViewX : sliderViewX;

  const finishReportedRef = useRef(false);
  useEffect(() => {
    if (room.status === 'playing') {
      finishReportedRef.current = false;
      return;
    }
    if (room.status === 'finished' && !finishReportedRef.current) {
      finishReportedRef.current = true;
      const outcome = room.isDraw ? 'draw' : room.winnerUid === actor.uid ? 'win' : 'loss';
      const myPts = Number(room.scores?.[actor.uid] || 0);
      onMatchFinish(
        outcome,
        room.isDraw ? 'Carrom Draw!' : `Final Score: ${myPts} pts`,
        outcome === 'win' ? 55 : outcome === 'draw' ? 25 : 15
      );
    }
  }, [room.status, room.winnerUid, room.isDraw, room.scores, actor.uid, onMatchFinish]);

  useEffect(() => {
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      if (remoteLerpRafRef.current) cancelAnimationFrame(remoteLerpRafRef.current);
    };
  }, []);

  // Reset local aim & striker preview when turn flips cleanly
  useEffect(() => {
    dragStartRef.current = null;
    setAimTargetCanonical(null);
    setSliderViewX(170);
    remoteStrikerDisplayRef.current = {
      x: 170,
      y: activeBaselineY,
      aimX: null,
      aimY: null,
    };
  }, [room.currentTurnUid, room.turnNumber, activeBaselineY]);

  // Throttled live preview publisher (80–120ms)
  const publishLivePreview = useCallback(
    (
      canonicalX: number,
      aim: { x: number; y: number } | null,
      isDragging: boolean,
      force = false
    ) => {
      if (!canShoot) return;
      const nowMs = Date.now();
      if (!force && nowMs - lastPreviewSentAtRef.current < PREVIEW_THROTTLE_MS) return;
      lastPreviewSentAtRef.current = nowMs;
      const dx = aim ? canonicalX - aim.x : 0;
      const dy = aim ? myBaselineY - aim.y : 0;
      const dist = aim ? Math.hypot(dx, dy) : 0;
      const angle = dist > 4 ? Math.atan2(dy, dx) : null;
      const power = dist > 4 ? Math.min(18, Math.max(0, dist * 0.22)) : 0;

      void syncLivePreview({
        roomCode: room.roomCode,
        uid: actor.uid,
        liveInput: {
          uid: actor.uid,
          strikerX: Number(canonicalX.toFixed(1)),
          strikerY: myBaselineY,
          aimX: aim ? Number(aim.x.toFixed(1)) : null,
          aimY: aim ? Number(aim.y.toFixed(1)) : null,
          angle: angle !== null ? Number(angle.toFixed(3)) : null,
          power: Number(power.toFixed(2)),
          isDragging,
          updatedAt: nowMs,
        },
        livePosition: {
          x: Number(canonicalX.toFixed(1)),
          y: myBaselineY,
          angle: angle !== null ? Number(angle.toFixed(3)) : undefined,
          updatedAt: nowMs,
        },
      });
    },
    [canShoot, myBaselineY, room.roomCode, actor.uid]
  );

  // Core deterministic elastic physics simulator (runs identically on BOTH clients!)
  const runDeterministicShotAnimation = useCallback(
    (shot: CarromShotBroadcast, startingCoins: CarromCoin[], isShooter: boolean) => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      soundFx.playMove();
      isSimulatingRef.current = true;
      setIsSimulating(true);
      setAimTargetCanonical(null);

      const bodies: SimBody[] = [
        ...startingCoins.map((c) => ({ ...c, vx: 0, vy: 0 })),
        {
          id: 'striker',
          x: shot.strikerX,
          y: shot.strikerY,
          vx: shot.vx,
          vy: shot.vy,
          r: 12,
          type: 'striker' as const,
          pocketed: false,
        },
      ];
      simBodiesRef.current = bodies;

      const alreadyPocketedIds = new Set(startingCoins.filter((c) => c.pocketed).map((c) => c.id));
      let frameCount = 0;

      const stepPhysics = () => {
        frameCount += 1;
        const subSteps = 3;
        const list = simBodiesRef.current || [];

        for (let s = 0; s < subSteps; s++) {
          list.forEach((b) => {
            if (b.pocketed) return;
            b.x += b.vx / subSteps;
            b.y += b.vy / subSteps;

            // Wall bounce (keep inside wood rim 14..326)
            const minBound = 14 + b.r;
            const maxBound = BOARD_SIZE - 14 - b.r;
            if (b.x < minBound) {
              b.x = minBound;
              b.vx = Math.abs(b.vx) * 0.85;
            } else if (b.x > maxBound) {
              b.x = maxBound;
              b.vx = -Math.abs(b.vx) * 0.85;
            }
            if (b.y < minBound) {
              b.y = minBound;
              b.vy = Math.abs(b.vy) * 0.85;
            } else if (b.y > maxBound) {
              b.y = maxBound;
              b.vy = -Math.abs(b.vy) * 0.85;
            }

            // Pocket detection
            for (const p of POCKETS) {
              if (Math.hypot(b.x - p.x, b.y - p.y) <= 16) {
                b.pocketed = true;
                b.vx = 0;
                b.vy = 0;
                soundFx.playCapture();
                break;
              }
            }
          });

          // Pairwise elastic collisions
          for (let i = 0; i < list.length; i++) {
            const a = list[i];
            if (a.pocketed) continue;
            for (let j = i + 1; j < list.length; j++) {
              const b = list[j];
              if (b.pocketed) continue;
              const dx = b.x - a.x;
              const dy = b.y - a.y;
              const dist = Math.hypot(dx, dy);
              const minDist = a.r + b.r;
              if (dist > 0 && dist < minDist) {
                const nx = dx / dist;
                const ny = dy / dist;
                const overlap = (minDist - dist) * 0.52;
                a.x -= nx * overlap;
                a.y -= ny * overlap;
                b.x += nx * overlap;
                b.y += ny * overlap;

                const dvx = a.vx - b.vx;
                const dvy = a.vy - b.vy;
                const dot = dvx * nx + dvy * ny;
                if (dot > 0) {
                  const restitution = 0.9;
                  const imp = dot * restitution;
                  a.vx -= imp * nx;
                  a.vy -= imp * ny;
                  b.vx += imp * nx;
                  b.vy += imp * ny;
                }
              }
            }
          }
        }

        // Friction damping
        let maxSpeed = 0;
        list.forEach((b) => {
          if (b.pocketed) return;
          b.vx *= 0.976;
          b.vy *= 0.976;
          if (Math.hypot(b.vx, b.vy) < 0.08) {
            b.vx = 0;
            b.vy = 0;
          }
          maxSpeed = Math.max(maxSpeed, Math.hypot(b.vx, b.vy));
        });

        const canvas = canvasRef.current;
        const ctx = canvas?.getContext('2d');
        if (ctx) {
          const strikerBody = list.find((b) => b.id === 'striker');
          const coinList = list.filter((b) => b.type !== 'striker') as CarromCoin[];
          drawBoard(
            ctx,
            coinList,
            {
              x: strikerBody?.x ?? shot.strikerX,
              y: strikerBody?.y ?? shot.strikerY,
              r: 12,
              visible: Boolean(strikerBody && !strikerBody.pocketed),
              color: isShooter ? '#06B6D4' : '#F59E0B',
            },
            null,
            false,
            isFlippedView
          );
        }

        if (maxSpeed > 0.08 && frameCount < 240) {
          rafRef.current = requestAnimationFrame(stepPhysics);
        } else {
          isSimulatingRef.current = false;
          setIsSimulating(false);
          if (isShooter) {
            const strikerBody = list.find((b) => b.id === 'striker');
            const foul = Boolean(strikerBody?.pocketed);
            const nextCoins = list
              .filter((b) => b.type !== 'striker')
              .map((b) => ({
                id: b.id,
                x: Number(b.x.toFixed(1)),
                y: Number(b.y.toFixed(1)),
                vx: 0,
                vy: 0,
                r: b.r,
                type: b.type as 'white' | 'black' | 'queen',
                pocketed: b.pocketed,
              }));

            let pointsAdded = 0;
            let pocketedCount = 0;
            let queenPocketedNow = false;
            nextCoins.forEach((c) => {
              if (c.pocketed && !alreadyPocketedIds.has(c.id)) {
                if (c.type === 'queen') {
                  queenPocketedNow = true;
                } else {
                  pocketedCount += 1;
                  pointsAdded += 10;
                }
              }
            });

            const actionLog = foul
              ? `${actor.name} committed a striker foul (-5 pts).`
              : pocketedCount > 0 || queenPocketedNow
              ? `${actor.name} pocketed ${pocketedCount + (queenPocketedNow ? 1 : 0)} coin(s) (+${pointsAdded} pts)!`
              : `${actor.name} shot — turn passes.`;

            void commitCarromShotResult({
              roomCode: room.roomCode,
              actorUid: actor.uid,
              shotId: shot.shotId,
              nextCoins,
              pointsAdded,
              pocketedThisShot: pocketedCount,
              queenPocketedNow,
              foul,
              actionLog,
            });
          }
        }
      };

      rafRef.current = requestAnimationFrame(stepPhysics);
    },
    [actor.name, actor.uid, isFlippedView, room.roomCode]
  );

  // Trigger opponent's exact shot animation whenever a fresh `lastShot` arrives via onSnapshot
  useEffect(() => {
    const incomingShot = room.lastShot;
    if (!incomingShot?.shotId) return;
    if (incomingShot.shotId === lastAnimatedShotIdRef.current) return;
    if (incomingShot.shooterUid === actor.uid) return;
    if (Date.now() - (incomingShot.createdAt || 0) > 6000) return;

    lastAnimatedShotIdRef.current = incomingShot.shotId;
    runDeterministicShotAnimation(incomingShot, coinsRef.current, false);
  }, [room.lastShot, actor.uid, runDeterministicShotAnimation]);

  // Smooth 60fps remote striker & aim arrow interpolation when watching opponent
  useEffect(() => {
    if (isSimulating || isMyTurn || room.status !== 'playing') {
      if (remoteLerpRafRef.current) cancelAnimationFrame(remoteLerpRafRef.current);
      return;
    }

    const activeUid = activeSeat?.uid || room.currentTurnUid || '';
    const liveInput = room.liveInput?.uid === activeUid ? room.liveInput : null;
    const livePos = activeUid ? room.livePositions?.[activeUid] : undefined;
    const targetX = Number.isFinite(liveInput?.strikerX)
      ? Number(liveInput!.strikerX)
      : Number.isFinite(livePos?.x)
      ? Number(livePos!.x)
      : 170;
    const targetY = Number.isFinite(liveInput?.strikerY) ? Number(liveInput!.strikerY) : activeBaselineY;
    const targetAim =
      liveInput?.isDragging &&
      Number.isFinite(liveInput.aimX) &&
      Number.isFinite(liveInput.aimY)
        ? { x: Number(liveInput.aimX), y: Number(liveInput.aimY) }
        : null;

    let stopped = false;
    const animateRemote = () => {
      if (stopped || isSimulatingRef.current) return;
      const cur = remoteStrikerDisplayRef.current;
      cur.x += (targetX - cur.x) * 0.35;
      cur.y += (targetY - cur.y) * 0.35;
      cur.aimX = targetAim ? targetAim.x : null;
      cur.aimY = targetAim ? targetAim.y : null;

      const canvas = canvasRef.current;
      const ctx = canvas?.getContext('2d');
      if (ctx) {
        drawBoard(
          ctx,
          coinsRef.current,
          { x: cur.x, y: cur.y, r: 12, visible: true, color: '#F59E0B' },
          cur.aimX !== null && cur.aimY !== null ? { x: cur.aimX, y: cur.aimY } : null,
          Boolean(targetAim),
          isFlippedView
        );
      }
      if (Math.abs(targetX - cur.x) > 0.3 || Math.abs(targetY - cur.y) > 0.3) {
        remoteLerpRafRef.current = requestAnimationFrame(animateRemote);
      }
    };

    remoteLerpRafRef.current = requestAnimationFrame(animateRemote);
    return () => {
      stopped = true;
      if (remoteLerpRafRef.current) cancelAnimationFrame(remoteLerpRafRef.current);
    };
  }, [
    room.liveInput,
    room.livePositions,
    room.currentTurnUid,
    room.status,
    activeSeat?.uid,
    activeBaselineY,
    isMyTurn,
    isSimulating,
    isFlippedView,
    coins,
  ]);

  // Draw Carrom Board cleanly when local player owns turn
  useEffect(() => {
    if (isSimulating || !isMyTurn) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    drawBoard(
      ctx,
      coins,
      { x: myStrikerCanonicalX, y: myBaselineY, r: 12, visible: true, color: '#06B6D4' },
      aimTargetCanonical,
      canShoot,
      isFlippedView
    );
  }, [coins, myStrikerCanonicalX, myBaselineY, aimTargetCanonical, canShoot, isMyTurn, isSimulating, isFlippedView]);

  const launchShot = async (vx: number, vy: number) => {
    if (!canShoot) return;
    const shotId = `shot_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const power = Number(Math.hypot(vx, vy).toFixed(2));
    const angle = Number(Math.atan2(vy, vx).toFixed(3));
    const shot: CarromShotBroadcast = {
      shotId,
      shooterUid: actor.uid,
      strikerX: Number(myStrikerCanonicalX.toFixed(1)),
      strikerY: myBaselineY,
      vx: Number(vx.toFixed(3)),
      vy: Number(vy.toFixed(3)),
      angle,
      power,
      createdAt: Date.now(),
    };

    lastAnimatedShotIdRef.current = shotId;
    // Animate locally immediately and broadcast exact shot parameters for opponent replay
    runDeterministicShotAnimation(shot, coinsRef.current, true);
    void broadcastCarromShot({
      roomCode: room.roomCode,
      actorUid: actor.uid,
      shot,
    });
  };

  // Convert screen pointer coordinates into canonical 340×340 board coordinates
  const getCanonicalBoardCoords = (clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: myStrikerCanonicalX, y: myBaselineY };
    const rect = canvas.getBoundingClientRect();
    const viewX = ((clientX - rect.left) / rect.width) * BOARD_SIZE;
    const viewY = ((clientY - rect.top) / rect.height) * BOARD_SIZE;
    return isFlippedView
      ? { x: BOARD_SIZE - viewX, y: BOARD_SIZE - viewY }
      : { x: viewX, y: viewY };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!canShoot) return;
    const pos = getCanonicalBoardCoords(e.clientX, e.clientY);
    dragStartRef.current = pos;
    setAimTargetCanonical(pos);
    publishLivePreview(myStrikerCanonicalX, pos, true, true);
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!dragStartRef.current || !canShoot) return;
    const pos = getCanonicalBoardCoords(e.clientX, e.clientY);
    setAimTargetCanonical(pos);
    publishLivePreview(myStrikerCanonicalX, pos, true, false);
  };

  const handlePointerUp = () => {
    if (!dragStartRef.current || !aimTargetCanonical || !canShoot) {
      dragStartRef.current = null;
      setAimTargetCanonical(null);
      return;
    }
    const dx = myStrikerCanonicalX - aimTargetCanonical.x;
    const dy = myBaselineY - aimTargetCanonical.y;
    const pullDist = Math.hypot(dx, dy);
    dragStartRef.current = null;
    if (pullDist < 10) {
      setAimTargetCanonical(null);
      publishLivePreview(myStrikerCanonicalX, null, false, true);
      return;
    }
    const power = Math.min(18, Math.max(7, pullDist * 0.22));
    const vx = (dx / pullDist) * power;
    const vy = (dy / pullDist) * power;
    void launchShot(vx, vy);
  };

  const handleSliderChange = (nextViewX: number) => {
    setSliderViewX(nextViewX);
    const nextCanonicalX = isFlippedView ? BOARD_SIZE - nextViewX : nextViewX;
    publishLivePreview(nextCanonicalX, aimTargetCanonical, Boolean(dragStartRef.current), false);
  };

  const handleQuickStrike = () => {
    if (!canShoot) return;
    const targetCoin = coins.find((c) => !c.pocketed);
    if (!targetCoin) return;
    const dx = targetCoin.x - myStrikerCanonicalX;
    const dy = targetCoin.y - myBaselineY;
    const dist = Math.max(1, Math.hypot(dx, dy));
    void launchShot((dx / dist) * 14.5, (dy / dist) * 14.5);
  };

  const remainingCount = coins.filter((c) => !c.pocketed).length;
  const roundNumber = Math.max(1, Number(room.roundNumber || 1));
  const turnNumber = Math.max(1, Number(room.turnNumber || 1));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 rounded-2xl bg-slate-100 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700">
        <div className="flex items-center gap-2 text-xs font-bold text-slate-900 dark:text-white flex-wrap">
          <Crosshair className="w-4 h-4 text-amber-500 shrink-0" />
          {room.status === 'finished' ? (
            <span>{room.lastActionText}</span>
          ) : roomPhase === 'animating' || isSimulating ? (
            <span className="px-2 py-0.5 rounded-lg bg-sky-500/20 text-sky-700 dark:text-sky-300 border border-sky-400/40">
              Shot in Motion...
            </span>
          ) : isMyTurn ? (
            <span className="px-2 py-0.5 rounded-lg bg-emerald-600 text-white shadow-sm">
              Your Turn
            </span>
          ) : (
            <span className="px-2 py-0.5 rounded-lg bg-amber-500/20 text-amber-800 dark:text-amber-300 border border-amber-400/40">
              Opponent&apos;s Turn
            </span>
          )}
          <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
            {room.status === 'finished'
              ? `Round ${roundNumber}`
              : isMyTurn && roomPhase === 'playing'
              ? 'Slide striker, drag back to aim & release!'
              : `${activeSeat?.name || 'Opponent'} ${
                  activeSeat?.isBot ? '· AI shooting...' : `· Round ${roundNumber} · Turn ${turnNumber}`
                }`}
          </span>
        </div>

        {room.status === 'playing' && !activeSeat?.isBot && (
          <span
            className={`text-xs font-mono font-black tabular-nums ${
              turnSecondsLeft <= 4 ? 'text-rose-600' : 'text-blue-600 dark:text-blue-400'
            }`}
          >
            {turnSecondsLeft}s
          </span>
        )}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-[1fr_250px] gap-4 items-start">
        <div className="flex flex-col items-center space-y-3">
          <div className="p-2.5 rounded-3xl bg-amber-900 dark:bg-amber-950 shadow-xl border-2 border-amber-800">
            <canvas
              ref={canvasRef}
              width={BOARD_SIZE}
              height={BOARD_SIZE}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              className={`w-full max-w-[340px] aspect-square rounded-2xl touch-none block ${
                canShoot ? 'cursor-crosshair' : 'cursor-not-allowed opacity-95'
              }`}
            />
          </div>

          <div className="w-full max-w-[340px] flex items-center gap-3">
            <input
              type="range"
              min={72}
              max={268}
              value={sliderViewX}
              disabled={!canShoot}
              onChange={(e) => handleSliderChange(Number(e.target.value))}
              className="flex-1 accent-amber-600 disabled:opacity-45"
              aria-label="Position Carrom Striker"
            />
            <button
              type="button"
              disabled={!canShoot}
              onClick={handleQuickStrike}
              className="px-4 py-2 min-h-[40px] rounded-xl bg-amber-600 hover:bg-amber-700 disabled:opacity-45 text-white font-bold text-xs shrink-0 transition-colors"
            >
              Strike!
            </button>
          </div>
        </div>

        <div className="space-y-3 bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-800 rounded-3xl p-4">
          <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
            Scoreboard · {remainingCount} Coins Left
          </p>
          <div className="space-y-2">
            {room.seats.map((s) => {
              const active = s.uid === room.currentTurnUid && room.status === 'playing';
              return (
                <div
                  key={s.uid}
                  className={`flex items-center justify-between text-xs p-2.5 rounded-xl border transition-colors ${
                    active
                      ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-400/70'
                      : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700'
                  }`}
                >
                  <span className="font-bold text-slate-800 dark:text-slate-100 truncate">
                    {s.name} {s.uid === actor.uid ? '(You)' : ''}
                  </span>
                  <span className="font-mono font-black text-amber-600 dark:text-amber-400 tabular-nums">
                    {room.scores?.[s.uid] || 0} pts
                  </span>
                </div>
              );
            })}
          </div>

          {room.status === 'finished' && (
            <div className="p-3 rounded-2xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-center space-y-1">
              <Trophy className="w-5 h-5 text-amber-500 mx-auto" />
              <p className="text-xs font-bold text-emerald-700 dark:text-emerald-300">
                {room.lastActionText}
              </p>
            </div>
          )}

          {log.length > 0 && (
            <div className="space-y-1 pt-2 border-t border-slate-200 dark:border-slate-700">
              {log.slice(0, 4).map((entry, idx) => (
                <p key={idx} className="text-[11px] text-slate-500 dark:text-slate-400 leading-snug">
                  {entry}
                </p>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

function drawBoard(
  ctx: CanvasRenderingContext2D,
  coins: CarromCoin[],
  striker: { x: number; y: number; r: number; visible: boolean; color?: string },
  aimTarget: { x: number; y: number } | null,
  showAimLine: boolean,
  isFlippedView: boolean
) {
  ctx.save();
  ctx.clearRect(0, 0, BOARD_SIZE, BOARD_SIZE);

  if (isFlippedView) {
    ctx.translate(BOARD_SIZE, BOARD_SIZE);
    ctx.rotate(Math.PI);
  }

  // Cream playing surface
  ctx.fillStyle = '#F7E7CE';
  ctx.fillRect(0, 0, BOARD_SIZE, BOARD_SIZE);

  // Subtle wood inner border
  ctx.strokeStyle = '#92400E';
  ctx.lineWidth = 4;
  ctx.strokeRect(12, 12, BOARD_SIZE - 24, BOARD_SIZE - 24);

  // Corner pockets
  POCKETS.forEach((p) => {
    ctx.beginPath();
    ctx.arc(p.x, p.y, 15, 0, Math.PI * 2);
    ctx.fillStyle = '#1E293B';
    ctx.fill();
  });

  // Center circle & queen ring
  ctx.beginPath();
  ctx.arc(170, 170, 52, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(180, 83, 9, 0.35)';
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(170, 170, 16, 0, Math.PI * 2);
  ctx.strokeStyle = '#DC2626';
  ctx.lineWidth = 1.5;
  ctx.stroke();

  // Baselines (Top & Bottom)
  [P2_BASELINE_Y, P1_BASELINE_Y].forEach((y) => {
    ctx.strokeStyle = '#B45309';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(72, y - 8);
    ctx.lineTo(268, y - 8);
    ctx.moveTo(72, y + 8);
    ctx.lineTo(268, y + 8);
    ctx.stroke();

    [72, 268].forEach((cx) => {
      ctx.beginPath();
      ctx.arc(cx, y, 8, 0, Math.PI * 2);
      ctx.fillStyle = '#DC2626';
      ctx.fill();
    });
  });

  // Coins
  coins.forEach((c) => {
    if (c.pocketed) return;
    ctx.beginPath();
    ctx.arc(c.x, c.y, c.r, 0, Math.PI * 2);
    ctx.fillStyle =
      c.type === 'queen' ? '#E11D48' : c.type === 'white' ? '#FFFBEB' : '#1E293B';
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = c.type === 'white' ? '#D97706' : '#0F172A';
    ctx.stroke();
  });

  // Live Aim Slingshot Line (visible on BOTH shooter's & opponent's screen!)
  if (showAimLine && aimTarget && striker.visible) {
    const dx = striker.x - aimTarget.x;
    const dy = striker.y - aimTarget.y;
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = striker.color || '#0284C7';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(striker.x, striker.y);
    ctx.lineTo(striker.x + dx * 1.4, striker.y + dy * 1.4);
    ctx.stroke();
    ctx.restore();
  }

  // Striker
  if (striker.visible) {
    ctx.beginPath();
    ctx.arc(striker.x, striker.y, striker.r, 0, Math.PI * 2);
    ctx.fillStyle = striker.color || '#06B6D4';
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = '#0F172A';
    ctx.stroke();
  }

  ctx.restore();
}
