// @LOCKED-CORE: DO NOT MODIFY EXISTING LOGIC OR LAYOUT
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Quiz Battle Arena — 10-Round Real-Time Head-to-Head Trivia Synced via `game_rooms/{roomCode}`
 * - Shared seeded 10-question pack in `boardState.questions`
 * - Both seats answer concurrently per question; speed bonus awarded on fast correct picks
 * - Seamlessly integrates with 1000ms AI Bot Auto-Play and 12s Human Turn Countdown
 */

import React, { useEffect, useRef } from 'react';
import { Brain, CheckCircle2, Trophy, XCircle } from 'lucide-react';
import { soundFx } from '../../utils/soundFx';
import { GameRoomDoc, GamingActor } from '../types';
import { submitQuizAnswerForRoom } from '../turnLogic';

interface QuizQuestionItem {
  id: string;
  question: string;
  options: string[];
  answer: number;
  category?: string;
}

interface QuizBattleArenaProps {
  room: GameRoomDoc;
  actor: GamingActor;
  turnSecondsLeft: number;
  onMatchFinish: (outcome: 'win' | 'loss' | 'draw', summary: string, points: number) => void;
}

export const QuizBattleArena: React.FC<QuizBattleArenaProps> = ({
  room,
  actor,
  turnSecondsLeft,
  onMatchFinish,
}) => {
  const bs = room.boardState || {};
  const questions: QuizQuestionItem[] = Array.isArray(bs.questions) ? bs.questions : [];
  const qIndex = Number(bs.index || 0);
  const currQ = questions[qIndex];
  const answersByQ = bs.answersByQ || {};
  const currentAnswers: Record<string, number> = answersByQ[String(qIndex)] || {};
  const myChoice = currentAnswers[actor.uid];
  const hasAnswered = myChoice !== undefined;

  const finishReportedRef = useRef(false);
  useEffect(() => {
    if (room.status === 'playing') {
      finishReportedRef.current = false;
      return;
    }
    if (room.status === 'finished' && !finishReportedRef.current) {
      finishReportedRef.current = true;
      const outcome = room.isDraw ? 'draw' : room.winnerUid === actor.uid ? 'win' : 'loss';
      const myScore = Number(room.scores?.[actor.uid] || 0);
      onMatchFinish(
        outcome,
        room.isDraw ? `Tied at ${myScore} pts!` : `Scored ${myScore} pts in 10 rounds`,
        outcome === 'win' ? 50 : outcome === 'draw' ? 25 : 15
      );
    }
  }, [room.status, room.winnerUid, room.isDraw, room.scores, actor.uid, onMatchFinish]);

  const handleSelectOption = async (optIdx: number) => {
    if (room.status !== 'playing' || !currQ || hasAnswered) return;
    if (optIdx === currQ.answer) {
      soundFx.playCapture();
    } else {
      soundFx.playError();
    }
    const speedBonus = Math.min(25, Math.max(0, turnSecondsLeft * 2));
    await submitQuizAnswerForRoom(room.roomCode, actor.uid, qIndex, optIdx, speedBonus);
  };

  return (
    <div className="space-y-4">
      {/* Header & Countdown */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 rounded-2xl bg-slate-100 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700">
        <div className="flex items-center gap-2 text-xs font-bold text-slate-900 dark:text-white">
          <Brain className="w-4 h-4 text-violet-500" />
          <span>
            {room.status === 'finished'
              ? 'Quiz Battle Complete!'
              : `Question ${Math.min(questions.length, qIndex + 1)} of ${questions.length}${
                  currQ?.category ? ` · ${currQ.category}` : ''
                }`}
          </span>
        </div>

        {room.status === 'playing' && (
          <span
            className={`text-xs font-mono font-black tabular-nums ${
              turnSecondsLeft <= 4 ? 'text-rose-600' : 'text-blue-600 dark:text-blue-400'
            }`}
          >
            {turnSecondsLeft}s
          </span>
        )}
      </div>

      {/* Player Scorecards */}
      <div className="grid grid-cols-2 gap-3">
        {room.seats.slice(0, 2).map((seat, idx) => {
          const score = Number(room.scores?.[seat.uid] || 0);
          const answered = currentAnswers[seat.uid] !== undefined;
          return (
            <div
              key={seat.uid}
              className="p-3 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2"
            >
              <div className="min-w-0">
                <p className="text-xs font-bold text-slate-900 dark:text-white truncate">
                  {seat.name} {seat.uid === actor.uid ? '(You)' : ''}
                </p>
                <p className="text-[11px] text-slate-500">
                  {room.status === 'finished'
                    ? room.winnerUid === seat.uid
                      ? 'Winner'
                      : 'Finished'
                    : answered
                    ? 'Answered ✓'
                    : seat.isBot
                    ? 'AI thinking...'
                    : 'Answering...'}
                </p>
              </div>
              <span
                className={`text-sm font-mono font-black tabular-nums ${
                  idx === 0 ? 'text-cyan-600 dark:text-cyan-400' : 'text-amber-600 dark:text-amber-400'
                }`}
              >
                {score}
              </span>
            </div>
          );
        })}
      </div>

      {/* Question Card */}
      {room.status === 'finished' ? (
        <div className="p-6 rounded-3xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 text-center space-y-2">
          <Trophy className="w-8 h-8 text-amber-500 mx-auto" />
          <h4 className="text-base font-extrabold text-slate-900 dark:text-white">
            {room.isDraw
              ? 'Quiz Tied!'
              : `${room.seats.find((s) => s.uid === room.winnerUid)?.name || 'Player'} Wins!`}
          </h4>
          <p className="text-xs text-slate-600 dark:text-slate-300">
            Your final score: {room.scores?.[actor.uid] || 0} pts
          </p>
        </div>
      ) : currQ ? (
        <div className="p-5 rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-4">
          <h3 className="text-base font-bold text-slate-900 dark:text-white leading-snug">
            {currQ.question}
          </h3>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            {currQ.options.map((opt, idx) => {
              const isChosen = myChoice === idx;
              const isCorrect = currQ.answer === idx;
              let cardStyle =
                'bg-slate-50 dark:bg-slate-800/70 border-slate-200 dark:border-slate-700 hover:border-blue-500 text-slate-900 dark:text-white';
              if (hasAnswered) {
                if (isCorrect) {
                  cardStyle =
                    'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-500 text-emerald-700 dark:text-emerald-300';
                } else if (isChosen) {
                  cardStyle =
                    'bg-rose-50 dark:bg-rose-950/40 border-rose-500 text-rose-700 dark:text-rose-300';
                } else {
                  cardStyle =
                    'bg-slate-50 dark:bg-slate-800/40 border-slate-200 dark:border-slate-800 text-slate-400';
                }
              }

              return (
                <button
                  key={idx}
                  type="button"
                  disabled={hasAnswered}
                  onClick={() => handleSelectOption(idx)}
                  className={`p-3.5 min-h-[48px] rounded-2xl border-2 text-left text-xs font-bold flex items-center justify-between gap-2 transition-colors ${cardStyle}`}
                >
                  <span className="leading-snug">
                    <span className="font-mono opacity-60 mr-1.5">
                      {String.fromCharCode(65 + idx)}.
                    </span>
                    {opt}
                  </span>
                  {hasAnswered && isCorrect && (
                    <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
                  )}
                  {hasAnswered && isChosen && !isCorrect && (
                    <XCircle className="w-4 h-4 text-rose-500 shrink-0" />
                  )}
                </button>
              );
            })}
          </div>

          {hasAnswered && (
            <p className="text-xs font-semibold text-slate-500 text-center">
              Waiting for opponent answer to advance to the next question...
            </p>
          )}
        </div>
      ) : null}
    </div>
  );
};
