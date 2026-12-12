// @LOCKED-CORE: DO NOT MODIFY EXISTING LOGIC OR LAYOUT
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Carrom Arena — 340x340 Wood-Frame Elastic Physics Synced via `game_rooms/{roomCode}`
 * - Slide striker along baseline, drag-to-aim slingshot or quick Strike button
 * - Commits pocketed coins, Queen cover rule & scores atomically via `commitCarromShotResult`
 */

import React, { useEffect, useRef, useState } from 'react';
import { Crosshair, Trophy } from 'lucide-react';
import { soundFx } from '../../utils/soundFx';
import { GameRoomDoc, GamingActor } from '../types';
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
  const activeSeat = room.seats[room.currentTurnIndex];

  const [strikerX, setStrikerX] = useState(170);
  const [aimTarget, setAimTarget] = useState<{ x: number; y: number } | null>(null);
  const [isSimulating, setIsSimulating] = useState(false);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const simBodiesRef = useRef<SimBody[] | null>(null);
  const rafRef = useRef<number | null>(null);
  const dragStartRef = useRef<{ x: number; y: number } | null>(null);

  const strikerY = 282;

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
    };
  }, []);

  // Draw Carrom Board cleanly whenever coins/striker/aim change
  useEffect(() => {
    if (isSimulating) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    drawBoard(ctx, coins, { x: strikerX, y: strikerY, r: 12, visible: true }, aimTarget, isMyTurn);
  }, [coins, strikerX, aimTarget, isMyTurn, isSimulating]);

  const launchShot = (vx: number, vy: number) => {
    if (!isMyTurn || isSimulating || room.status !== 'playing') return;
    soundFx.playMove();
    setIsSimulating(true);
    setAimTarget(null);

    const bodies: SimBody[] = [
      ...coins.map((c) => ({ ...c, vx: 0, vy: 0 })),
      { id: 'striker', x: strikerX, y: strikerY, vx, vy, r: 12, type: 'striker' as const, pocketed: false },
    ];
    simBodiesRef.current = bodies;

    const alreadyPocketedIds = new Set(coins.filter((c) => c.pocketed).map((c) => c.id));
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
            x: strikerBody?.x ?? strikerX,
            y: strikerBody?.y ?? strikerY,
            r: 12,
            visible: Boolean(strikerBody && !strikerBody.pocketed),
          },
          null,
          false
        );
      }

      if (maxSpeed > 0.08 && frameCount < 240) {
        rafRef.current = requestAnimationFrame(stepPhysics);
      } else {
        // Shot finished -> commit atomically to Firestore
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

        setIsSimulating(false);
        void commitCarromShotResult({
          roomCode: room.roomCode,
          actorUid: actor.uid,
          nextCoins,
          pointsAdded,
          pocketedThisShot: pocketedCount,
          queenPocketedNow,
          foul,
          actionLog,
        });
      }
    };

    rafRef.current = requestAnimationFrame(stepPhysics);
  };

  const getBoardCoords = (clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: strikerX, y: strikerY };
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((clientX - rect.left) / rect.width) * BOARD_SIZE,
      y: ((clientY - rect.top) / rect.height) * BOARD_SIZE,
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!isMyTurn || isSimulating || room.status !== 'playing') return;
    const pos = getBoardCoords(e.clientX, e.clientY);
    dragStartRef.current = pos;
    setAimTarget(pos);
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!dragStartRef.current || !isMyTurn || isSimulating) return;
    setAimTarget(getBoardCoords(e.clientX, e.clientY));
  };

  const handlePointerUp = () => {
    if (!dragStartRef.current || !aimTarget || !isMyTurn || isSimulating) {
      dragStartRef.current = null;
      setAimTarget(null);
      return;
    }
    const dx = strikerX - aimTarget.x;
    const dy = strikerY - aimTarget.y;
    const pullDist = Math.hypot(dx, dy);
    dragStartRef.current = null;
    if (pullDist < 10) {
      setAimTarget(null);
      return;
    }
    const power = Math.min(18, Math.max(7, pullDist * 0.22));
    const vx = (dx / pullDist) * power;
    const vy = (dy / pullDist) * power;
    launchShot(vx, vy);
  };

  const handleQuickStrike = () => {
    if (!isMyTurn || isSimulating || room.status !== 'playing') return;
    const targetCoin = coins.find((c) => !c.pocketed);
    if (!targetCoin) return;
    const dx = targetCoin.x - strikerX;
    const dy = targetCoin.y - strikerY;
    const dist = Math.max(1, Math.hypot(dx, dy));
    launchShot((dx / dist) * 14.5, (dy / dist) * 14.5);
  };

  const remainingCount = coins.filter((c) => !c.pocketed).length;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 rounded-2xl bg-slate-100 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700">
        <div className="flex items-center gap-2 text-xs font-bold text-slate-900 dark:text-white">
          <Crosshair className="w-4 h-4 text-amber-500" />
          <span>
            {room.status === 'finished'
              ? room.lastActionText
              : isMyTurn
              ? 'Your Turn · Slide striker, drag back to aim & release!'
              : `${activeSeat?.name || 'Opponent'}'s Turn (${activeSeat?.isBot ? 'AI shooting in 1s...' : `${turnSecondsLeft}s`})`}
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
              className="w-full max-w-[340px] aspect-square rounded-2xl touch-none cursor-crosshair block"
            />
          </div>

          <div className="w-full max-w-[340px] flex items-center gap-3">
            <input
              type="range"
              min={72}
              max={268}
              value={strikerX}
              disabled={!isMyTurn || isSimulating || room.status !== 'playing'}
              onChange={(e) => setStrikerX(Number(e.target.value))}
              className="flex-1 accent-amber-600"
              aria-label="Position Carrom Striker"
            />
            <button
              type="button"
              disabled={!isMyTurn || isSimulating || room.status !== 'playing'}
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
            {room.seats.map((s) => (
              <div
                key={s.uid}
                className="flex items-center justify-between text-xs p-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700"
              >
                <span className="font-bold text-slate-800 dark:text-slate-100 truncate">
                  {s.name}
                </span>
                <span className="font-mono font-black text-amber-600 dark:text-amber-400 tabular-nums">
                  {room.scores?.[s.uid] || 0} pts
                </span>
              </div>
            ))}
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
  striker: { x: number; y: number; r: number; visible: boolean },
  aimTarget: { x: number; y: number } | null,
  isMyTurn: boolean
) {
  ctx.clearRect(0, 0, BOARD_SIZE, BOARD_SIZE);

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
  [58, 282].forEach((y) => {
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

  // Aim slingshot line
  if (isMyTurn && aimTarget && striker.visible) {
    const dx = striker.x - aimTarget.x;
    const dy = striker.y - aimTarget.y;
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = '#0284C7';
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
    ctx.fillStyle = '#06B6D4';
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = '#0F172A';
    ctx.stroke();
  }
}
