// @LOCKED-CORE: DO NOT MODIFY EXISTING LOGIC OR LAYOUT
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Chess Arena — Full Legal 8x8 Strategy Synced via `game_rooms/{roomCode}`
 * - P1 plays White, P2 / AI Bot plays Black
 * - Syncs atomically with 1000ms AI Bot Auto-Play and 12s Human Turn Countdown
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Crown, Trophy } from 'lucide-react';
import { getLegalMovesForSquare, getPieceColor } from '../../services/gameAIEngine';
import { soundFx } from '../../utils/soundFx';
import { GameRoomDoc, GamingActor } from '../types';
import { cellsToChessMatrix } from '../roomService';
import { moveChessPieceForRoom } from '../turnLogic';

interface ChessArenaProps {
  room: GameRoomDoc;
  actor: GamingActor;
  isMyTurn: boolean;
  turnSecondsLeft: number;
  onMatchFinish: (outcome: 'win' | 'loss' | 'draw', summary: string, points: number) => void;
}

export const ChessArena: React.FC<ChessArenaProps> = ({
  room,
  actor,
  isMyTurn,
  turnSecondsLeft,
  onMatchFinish,
}) => {
  const bs = room.boardState || {};
  const board = cellsToChessMatrix(bs.cells ?? bs.board);
  const chessStatus: string = bs.status || 'active';
  const lastMove = bs.lastMove || null;
  const captured = bs.captured || { white: [], black: [] };
  const log: string[] = Array.isArray(bs.log) ? bs.log : [];

  const myColor: 'white' | 'black' = room.seats[0]?.uid === actor.uid ? 'white' : 'black';
  const activeSeat = room.seats[room.currentTurnIndex];
  const roomPhase = room.phase || (room.status === 'playing' ? 'playing' : 'waiting');
  const canAct = isMyTurn && room.status === 'playing' && roomPhase === 'playing';
  const roundNum = Math.max(1, Number(room.roundNumber || 1));
  const turnNum = Math.max(1, Number(room.turnNumber || 1));
  const [selected, setSelected] = useState<[number, number] | null>(null);

  const legalTargets = useMemo(() => {
    if (!selected || !canAct) return [];
    return getLegalMovesForSquare(board, selected[0], selected[1], myColor);
  }, [board, selected, canAct, myColor]);

  useEffect(() => {
    setSelected(null);
  }, [room.currentTurnIndex, room.turnStartedAt]);

  const finishReportedRef = useRef(false);
  useEffect(() => {
    if (room.status === 'playing') {
      finishReportedRef.current = false;
      return;
    }
    if (room.status === 'finished' && !finishReportedRef.current) {
      finishReportedRef.current = true;
      const outcome = room.isDraw ? 'draw' : room.winnerUid === actor.uid ? 'win' : 'loss';
      onMatchFinish(
        outcome,
        room.isDraw ? 'Stalemate Draw' : room.lastActionText || 'Checkmate',
        outcome === 'win' ? 65 : outcome === 'draw' ? 25 : 15
      );
    }
  }, [room.status, room.winnerUid, room.isDraw, room.lastActionText, actor.uid, onMatchFinish]);

  const handleSquareClick = async (r: number, c: number) => {
    if (!canAct) return;
    if (selected) {
      const targetMove = legalTargets.find((m) => m.to[0] === r && m.to[1] === c);
      if (targetMove) {
        if (targetMove.captured) soundFx.playCapture();
        else soundFx.playMove();
        setSelected(null);
        await moveChessPieceForRoom(room.roomCode, actor.uid, selected, [r, c]);
        return;
      }
    }
    const piece = board[r]?.[c] || null;
    if (getPieceColor(piece) === myColor) {
      setSelected([r, c]);
    } else {
      setSelected(null);
    }
  };

  const displayRows = myColor === 'black' ? [7, 6, 5, 4, 3, 2, 1, 0] : [0, 1, 2, 3, 4, 5, 6, 7];
  const displayCols = myColor === 'black' ? [7, 6, 5, 4, 3, 2, 1, 0] : [0, 1, 2, 3, 4, 5, 6, 7];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 rounded-2xl bg-slate-100 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700">
        <div className="flex items-center gap-2 text-xs font-bold text-slate-900 dark:text-white flex-wrap">
          <Crown className="w-4 h-4 text-amber-500 shrink-0" />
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
              ? `(${myColor === 'white' ? 'White' : 'Black'})${chessStatus === 'check' ? ' — CHECK!' : ''}`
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

      <div className="grid grid-cols-1 lg:grid-cols-[1fr_250px] gap-4 items-start">
        <div className="w-full max-w-[440px] mx-auto aspect-square rounded-2xl overflow-hidden border-4 border-slate-800 shadow-lg grid grid-cols-8 grid-rows-8">
          {displayRows.map((r) =>
            displayCols.map((c) => {
              const isDark = (r + c) % 2 === 1;
              const isSelected = selected?.[0] === r && selected?.[1] === c;
              const isLegal = legalTargets.some((m) => m.to[0] === r && m.to[1] === c);
              const isLast =
                (lastMove?.from?.[0] === r && lastMove?.from?.[1] === c) ||
                (lastMove?.to?.[0] === r && lastMove?.to?.[1] === c);
              const piece = board[r]?.[c];
              return (
                <button
                  key={`${r}_${c}`}
                  type="button"
                  onClick={() => handleSquareClick(r, c)}
                  className={`relative flex items-center justify-center text-2xl sm:text-3xl select-none transition-colors ${
                    isSelected
                      ? 'bg-sky-400'
                      : isLast
                      ? isDark
                        ? 'bg-amber-700/80'
                        : 'bg-amber-200'
                      : isDark
                      ? 'bg-slate-600'
                      : 'bg-slate-100'
                  }`}
                >
                  {isLegal && (
                    <span
                      className={`absolute rounded-full pointer-events-none ${
                        piece
                          ? 'inset-1 border-4 border-emerald-500/80'
                          : 'w-3.5 h-3.5 bg-emerald-500/80'
                      }`}
                    />
                  )}
                  <span
                    className={
                      getPieceColor(piece || null) === 'white'
                        ? 'text-white drop-shadow-[0_1px_2px_rgba(0,0,0,0.85)]'
                        : 'text-slate-950'
                    }
                  >
                    {piece}
                  </span>
                </button>
              );
            })
          )}
        </div>

        <div className="space-y-3 bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-800 rounded-3xl p-4">
          <div className="space-y-1.5">
            <p className="text-[11px] font-bold text-slate-500">Players</p>
            {room.seats.slice(0, 2).map((s, idx) => (
              <div key={s.uid} className="flex items-center justify-between text-xs font-semibold">
                <span className="text-slate-900 dark:text-white truncate">
                  {idx === 0 ? '♔ White' : '♚ Black'} · {s.name}
                </span>
              </div>
            ))}
          </div>

          <div className="space-y-1 pt-2 border-t border-slate-200 dark:border-slate-700 text-xs">
            <p className="text-[11px] font-bold text-slate-500">Captured</p>
            <p className="min-h-[20px]">White: {(captured.white || []).join(' ') || '—'}</p>
            <p className="min-h-[20px]">Black: {(captured.black || []).join(' ') || '—'}</p>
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
              {log.slice(0, 5).map((entry, idx) => (
                <p key={idx} className="text-[11px] text-slate-500 dark:text-slate-400">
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
