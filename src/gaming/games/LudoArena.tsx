// @LOCKED-CORE: DO NOT MODIFY EXISTING LOGIC OR LAYOUT
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Ludo Arena — Synced 15x15 Board via `game_rooms/{roomCode}`
 * - Uses atomic Firestore transactions (`rollLudoDiceForRoom`, `moveLudoTokenForRoom`)
 * - Works seamlessly with 1000ms AI Bot Auto-Play and 12s Human Turn Countdown
 */

import React, { useEffect, useRef, useState } from 'react';
import { Dice5, Trophy } from 'lucide-react';
import { LudoBoard, LUDO_COLORS } from '../../components/games/LudoBoard';
import { soundFx } from '../../utils/soundFx';
import { GameRoomDoc, GamingActor } from '../types';
import { readLudoTokensMatrix } from '../roomService';
import { moveLudoTokenForRoom, rollLudoDiceForRoom } from '../turnLogic';

interface LudoArenaProps {
  room: GameRoomDoc;
  actor: GamingActor;
  isMyTurn: boolean;
  turnSecondsLeft: number;
  onMatchFinish: (outcome: 'win' | 'loss' | 'draw', summary: string, points: number) => void;
}

export const LudoArena: React.FC<LudoArenaProps> = ({
  room,
  actor,
  isMyTurn,
  turnSecondsLeft,
  onMatchFinish,
}) => {
  const [isRollingDice, setIsRollingDice] = useState(false);
  const bs = room.boardState || {};
  const tokens = readLudoTokensMatrix(bs.tokens);
  const phase: 'roll' | 'select' | 'finished' = bs.phase || 'roll';
  const legalTokens: number[] = Array.isArray(bs.legalTokens) ? bs.legalTokens : [];
  const diceVal = Number(room.diceValue || 6);
  const log: string[] = Array.isArray(bs.log) ? bs.log : [];
  const roomPhase = room.phase || (room.status === 'playing' ? 'playing' : 'waiting');
  const canAct = isMyTurn && room.status === 'playing' && roomPhase === 'playing';
  const roundNum = Math.max(1, Number(room.roundNumber || 1));
  const turnNum = Math.max(1, Number(room.turnNumber || 1));

  const inactiveSeats = room.seats.length <= 2 ? [1, 3] : room.seats.length === 3 ? [3] : [];
  const activeSeat = room.seats[room.currentTurnIndex];
  const activeCorner: 0 | 1 | 2 | 3 =
    room.seats.length <= 2
      ? room.currentTurnIndex === 0
        ? 0
        : 2
      : ((room.currentTurnIndex % 4) as 0 | 1 | 2 | 3);

  const mySeatIdx = Math.max(0, room.seats.findIndex((s) => s.uid === actor.uid));
  const myCorner: 0 | 1 | 2 | 3 =
    room.seats.length <= 2 ? (mySeatIdx === 0 ? 0 : 2) : ((mySeatIdx % 4) as 0 | 1 | 2 | 3);

  const finishReportedRef = useRef(false);
  useEffect(() => {
    if (room.status === 'playing') {
      finishReportedRef.current = false;
      return;
    }
    if (room.status === 'finished' && !finishReportedRef.current) {
      finishReportedRef.current = true;
      const won = room.winnerUid === actor.uid;
      const winnerName =
        room.seats.find((s) => s.uid === room.winnerUid)?.name || 'Opponent';
      onMatchFinish(
        won ? 'win' : 'loss',
        won ? 'All 4 Tokens Home!' : `${winnerName} won Ludo`,
        won ? 50 : 15
      );
    }
  }, [room.status, room.winnerUid, room.seats, actor.uid, onMatchFinish]);

  const handleRoll = async () => {
    if (!canAct || phase !== 'roll' || isRollingDice) return;
    setIsRollingDice(true);
    soundFx.playDice();
    try {
      await rollLudoDiceForRoom(room.roomCode, actor.uid);
    } finally {
      window.setTimeout(() => setIsRollingDice(false), 260);
    }
  };

  const handleTokenSelect = async (tokenIdx: number) => {
    if (!canAct || phase !== 'select' || activeCorner !== myCorner || !legalTokens.includes(tokenIdx)) {
      return;
    }
    soundFx.playMove();
    await moveLudoTokenForRoom(room.roomCode, actor.uid, tokenIdx);
  };

  return (
    <div className="space-y-4">
      {/* Turn & Countdown Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 rounded-2xl bg-slate-100 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700">
        <div className="flex items-center gap-2 text-xs font-bold text-slate-900 dark:text-white flex-wrap">
          <span
            className="w-3 h-3 rounded-full shrink-0"
            style={{ backgroundColor: LUDO_COLORS[activeCorner]?.hex || '#EF4444' }}
          />
          {room.status !== 'finished' && (
            <span
              className={`px-2 py-0.5 rounded-lg text-[10px] font-black uppercase tracking-wider ${
                canAct
                  ? 'bg-emerald-500 text-white'
                  : 'bg-amber-500/20 text-amber-700 dark:text-amber-300'
              }`}
            >
              {canAct ? 'Your Turn' : "Opponent's Turn"}
            </span>
          )}
          <span>
            {room.status === 'finished'
              ? room.lastActionText
              : canAct
              ? phase === 'select'
                ? `Rolled ${diceVal} — Tap a glowing token!`
                : 'Roll the Dice!'
              : `${activeSeat?.name || 'Opponent'} (${activeSeat?.isBot ? 'AI moving in 1s...' : `${turnSecondsLeft}s`})`}
          </span>
        </div>

        <div className="flex items-center gap-2">
          <span className="text-[11px] font-mono font-bold text-slate-500 dark:text-slate-400">
            R{roundNum} · T{turnNum}
          </span>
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
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-[1fr_260px] gap-4 items-start">
        <LudoBoard
          tokens={tokens}
          currentTurn={activeCorner}
          legalTokenIndices={canAct && phase === 'select' ? legalTokens : []}
          awaitingTokenChoice={canAct && phase === 'select'}
          inactiveSeats={inactiveSeats}
          onSelectToken={handleTokenSelect}
        />

        <div className="space-y-3 bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-800 rounded-3xl p-4">
          <div className="text-center space-y-2">
            <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
              Dice Value
            </p>
            <div
              className={`w-16 h-16 mx-auto rounded-2xl bg-white dark:bg-slate-900 border-2 border-slate-200 dark:border-slate-700 flex items-center justify-center text-3xl font-black text-slate-900 dark:text-white shadow-sm transition-transform duration-200 ${
                isRollingDice ? 'rotate-180 scale-110' : ''
              }`}
            >
              {diceVal}
            </div>
            <button
              type="button"
              disabled={!canAct || phase !== 'roll' || isRollingDice}
              onClick={handleRoll}
              className="w-full py-3 min-h-[44px] rounded-2xl bg-blue-600 hover:bg-blue-700 disabled:opacity-45 text-white font-bold text-xs flex items-center justify-center gap-2 transition-colors"
            >
              <Dice5 className="w-4 h-4" />
              <span>{phase === 'select' && canAct ? 'Pick a Token' : 'Roll Dice'}</span>
            </button>
          </div>

          <div className="space-y-1.5 pt-2 border-t border-slate-200 dark:border-slate-700">
            <p className="text-[11px] font-bold text-slate-500">Home Progress</p>
            {room.seats.map((s, idx) => {
              const cIdx = room.seats.length <= 2 ? (idx === 0 ? 0 : 2) : idx % 4;
              const homeCount = tokens[cIdx]?.filter((p) => p === 56).length || 0;
              return (
                <div key={s.uid} className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-slate-800 dark:text-slate-200 truncate">
                    {s.name} ({LUDO_COLORS[cIdx]?.name})
                  </span>
                  <span className="font-mono font-bold tabular-nums">{homeCount}/4</span>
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
