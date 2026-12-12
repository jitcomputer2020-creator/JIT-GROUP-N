/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * JIT Gaming Arena Hub — Clean Unified Launcher & Live Match Shell
 * - 6 Rebuilt Games: Tank Battle, Ludo, Carrom, Chess, Turbo Racing, Quiz Battle
 * - 4 Unified Modes: With Friend (4-digit room & Invite), Random (5s queue -> AI Bot), Open Group, AI Bot
 * - Built-in Self-Diagnostic Check (`System Check: All 6 Games & Live Sync Ready ✓`)
 * - Credits match points to both AuthContext (`awardGameResult`) and Firestore (`users/{phone10}`)
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Bot,
  Check,
  CheckCircle2,
  Copy,
  Gamepad2,
  Globe,
  HelpCircle,
  Info,
  Loader2,
  MessageSquare,
  Play,
  RotateCcw,
  Send,
  ShieldCheck,
  Sparkles,
  Trophy,
  UserPlus,
  Users,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { useAuth, isDemoProfileLike } from '../context/AuthContext';
import { useSocial } from '../context/SocialContext';
import { sendGameInviteToFriend } from '../lib/firebase';
import { NavTab, UserProfile } from '../types';
import { GameLogo } from '../components/games/GameLogo';
import { LeaderboardPanel } from '../components/games/LeaderboardPanel';
import { soundFx } from '../utils/soundFx';
import {
  GAMING_CATALOG,
  GameRoomDoc,
  GamingDifficulty,
  GamingGameId,
  GamingGameMeta,
  GamingMode,
  RANDOM_QUEUE_WAIT_MS,
} from './types';
import {
  cleanRoomCode,
  convertRoomToBotMatch,
  createGameRoom,
  creditWinPointsToUser,
  findOrCreateRandomRoom,
  getCatalogMeta,
  joinGameRoom,
  listOpenGroupRooms,
  rematchGameRoom,
  resolveGamingActor,
  runSelfDiagnosticCheck,
  sendRoomChatMessage,
  sendRoomReactionEmoji,
} from './roomService';
import { useGameRoom } from './useGameRoom';
import {
  executeCarromBotOrAutoTurn,
  executeChessBotOrAutoTurn,
  executeLudoBotOrAutoTurn,
  executeQuizBotOrAutoTurn,
} from './turnLogic';
import { TankBattleArena } from './games/TankBattleArena';
import { RacingArena } from './games/RacingArena';
import { LudoArena } from './games/LudoArena';
import { CarromArena } from './games/CarromArena';
import { ChessArena } from './games/ChessArena';
import { QuizBattleArena } from './games/QuizBattleArena';

interface GamingHubProps {
  onNavigate?: (tab: NavTab) => void;
}

const QUICK_EMOJIS = ['🔥', '👏', '😂', '🎯', '⚡', '🏆'];

export const GamingHub: React.FC<GamingHubProps> = () => {
  const { currentUser, registeredProfiles, awardGameResult } = useAuth();
  const { friendIds, pendingGameInvite, clearPendingGameInvite } = useSocial();

  const actor = useMemo(() => resolveGamingActor(currentUser), [currentUser]);
  const diagnostic = useMemo(() => runSelfDiagnosticCheck(), []);

  const [hubTab, setHubTab] = useState<'games' | 'open_groups' | 'leaderboard'>('games');
  const [showDiagDetails, setShowDiagDetails] = useState(false);
  const [soundMuted, setSoundMuted] = useState(() => soundFx.muted);
  const [rulesGame, setRulesGame] = useState<GamingGameMeta | null>(null);

  // Launcher modal state
  const [launcherGame, setLauncherGame] = useState<GamingGameMeta | null>(null);
  const [launcherMode, setLauncherMode] = useState<GamingMode>('friend');
  const [difficulty, setDifficulty] = useState<GamingDifficulty>('medium');
  const [joinCodeInput, setJoinCodeInput] = useState('');
  const [launcherBusy, setLauncherBusy] = useState(false);
  const [launcherError, setLauncherError] = useState('');
  const [invitedFriendId, setInvitedFriendId] = useState<string | null>(null);

  // Open Group lobby rooms
  const [openRooms, setOpenRooms] = useState<GameRoomDoc[]>([]);
  const [loadingOpenRooms, setLoadingOpenRooms] = useState(false);

  // Active room & queue countdown
  const [activeRoomCode, setActiveRoomCode] = useState<string | null>(null);
  const [randomQueueLeftMs, setRandomQueueLeftMs] = useState<number>(0);
  const [copiedRoom, setCopiedRoom] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [chatText, setChatText] = useState('');
  const [toastMsg, setToastMsg] = useState('');

  const awardedKeysRef = useRef<Set<string>>(new Set());

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
  }, []);

  useEffect(() => {
    if (!toastMsg) return;
    const t = window.setTimeout(() => setToastMsg(''), 3200);
    return () => window.clearTimeout(t);
  }, [toastMsg]);

  const handleBotTurn = useCallback(async (liveRoom: GameRoomDoc) => {
    if (liveRoom.gameId === 'ludo') return executeLudoBotOrAutoTurn(liveRoom);
    if (liveRoom.gameId === 'chess') return executeChessBotOrAutoTurn(liveRoom);
    if (liveRoom.gameId === 'carrom') return executeCarromBotOrAutoTurn(liveRoom);
    if (liveRoom.gameId === 'quiz') return executeQuizBotOrAutoTurn(liveRoom);
  }, []);

  const handleHumanTimeout = useCallback(async (liveRoom: GameRoomDoc) => {
    if (liveRoom.gameId === 'ludo') return executeLudoBotOrAutoTurn(liveRoom);
    if (liveRoom.gameId === 'chess') return executeChessBotOrAutoTurn(liveRoom);
    if (liveRoom.gameId === 'carrom') return executeCarromBotOrAutoTurn(liveRoom);
    if (liveRoom.gameId === 'quiz') return executeQuizBotOrAutoTurn(liveRoom);
  }, []);

  const { room, turnSecondsLeft, isTurnBasedGame, isMyTurn } = useGameRoom({
    roomCode: activeRoomCode,
    actor,
    onBotTurn: handleBotTurn,
    onHumanTimeout: handleHumanTimeout,
    onRoomClosed: () => {
      setActiveRoomCode(null);
      showToast('Room ended or closed.');
    },
  });

  // Auto-handle incoming friend invite deep-link from Messages / Notifications
  useEffect(() => {
    if (!pendingGameInvite?.roomId) return;
    const code = cleanRoomCode(pendingGameInvite.roomId);
    clearPendingGameInvite();
    if (!code) return;

    (async () => {
      const res = await joinGameRoom(code, actor);
      if (res.ok) {
        setActiveRoomCode(res.room.roomCode);
        showToast(`Joined Room #${res.room.roomCode}!`);
      } else {
        showToast(res.error);
      }
    })();
  }, [pendingGameInvite, actor, clearPendingGameInvite, showToast]);

  // 5-second Random Queue countdown -> Seamless Smart AI Bot transition
  useEffect(() => {
    if (!room || room.mode !== 'random' || room.status !== 'waiting' || room.seats.length >= 2) {
      setRandomQueueLeftMs(0);
      return;
    }

    const tick = () => {
      const elapsed = Math.max(0, Date.now() - (room.createdAt || Date.now()));
      const left = Math.max(0, RANDOM_QUEUE_WAIT_MS - elapsed);
      setRandomQueueLeftMs(left);
      if (left === 0 && room.hostUid === actor.uid) {
        void convertRoomToBotMatch(room.roomCode, room.difficulty);
      }
    };

    tick();
    const id = window.setInterval(tick, 250);
    return () => window.clearInterval(id);
  }, [room, actor.uid]);

  const refreshOpenRooms = useCallback(async (gameId?: GamingGameId) => {
    setLoadingOpenRooms(true);
    try {
      const list = await listOpenGroupRooms(gameId);
      setOpenRooms(list);
    } finally {
      setLoadingOpenRooms(false);
    }
  }, []);

  useEffect(() => {
    if (hubTab === 'open_groups') {
      void refreshOpenRooms();
    }
  }, [hubTab, refreshOpenRooms]);

  useEffect(() => {
    if (launcherGame && launcherMode === 'open_group') {
      void refreshOpenRooms(launcherGame.id);
    }
  }, [launcherGame, launcherMode, refreshOpenRooms]);

  const realFriends = useMemo(() => {
    const friendSet = new Set(friendIds);
    return registeredProfiles.filter(
      (p) =>
        p.id !== currentUser?.id &&
        !isDemoProfileLike(p) &&
        friendSet.has(p.id)
    );
  }, [registeredProfiles, friendIds, currentUser?.id]);

  const handleToggleSound = () => {
    const nextMuted = !soundFx.muted;
    soundFx.muted = nextMuted;
    setSoundMuted(nextMuted);
  };

  const openLauncher = (game: GamingGameMeta, initialMode: GamingMode = 'friend') => {
    setLauncherGame(game);
    setLauncherMode(initialMode);
    setLauncherError('');
    setJoinCodeInput('');
    setInvitedFriendId(null);
  };

  const handleCreateFriendRoom = async () => {
    if (!launcherGame) return;
    setLauncherBusy(true);
    setLauncherError('');
    try {
      const created = await createGameRoom({
        gameId: launcherGame.id,
        mode: 'friend',
        actor,
        difficulty,
        withBotImmediate: false,
      });
      setLauncherGame(null);
      setActiveRoomCode(created.roomCode);
    } catch (err: any) {
      setLauncherError(err?.message || 'Could not create room.');
    } finally {
      setLauncherBusy(false);
    }
  };

  const handleJoinRoomByCode = async (rawCode?: string) => {
    const code = cleanRoomCode(rawCode ?? joinCodeInput);
    if (!code || code.length < 4) {
      setLauncherError('Enter a valid 4-digit room code.');
      return;
    }
    setLauncherBusy(true);
    setLauncherError('');
    try {
      const res = await joinGameRoom(code, actor);
      if (!res.ok) {
        setLauncherError(res.error);
        return;
      }
      setLauncherGame(null);
      setActiveRoomCode(res.room.roomCode);
    } finally {
      setLauncherBusy(false);
    }
  };

  const handleInviteFriendToGame = async (friend: UserProfile) => {
    if (!launcherGame || !currentUser) return;
    setLauncherBusy(true);
    setLauncherError('');
    setInvitedFriendId(friend.id);
    try {
      const created = await createGameRoom({
        gameId: launcherGame.id,
        mode: 'friend',
        actor,
        difficulty,
        withBotImmediate: false,
      });
      await sendGameInviteToFriend({
        fromUser: {
          id: currentUser.id,
          fullName: actor.name,
          avatarUrl: currentUser.avatarUrl,
          contactNumber: currentUser.contactNumber,
        },
        friend: {
          id: friend.id,
          fullName: friend.fullName,
          avatarUrl: friend.avatarUrl,
          contactNumber: friend.contactNumber,
        },
        roomId: created.roomCode,
        gameId: launcherGame.id,
        gameName: launcherGame.name,
      });
      setLauncherGame(null);
      setActiveRoomCode(created.roomCode);
      showToast(`Invited ${friend.fullName} to Room #${created.roomCode}!`);
    } catch (err: any) {
      setLauncherError(err?.message || 'Failed to send invite.');
    } finally {
      setLauncherBusy(false);
      setInvitedFriendId(null);
    }
  };

  const handleStartRandomQueue = async () => {
    if (!launcherGame) return;
    setLauncherBusy(true);
    setLauncherError('');
    try {
      const matched = await findOrCreateRandomRoom(launcherGame.id, actor, difficulty);
      setLauncherGame(null);
      setActiveRoomCode(matched.roomCode);
    } catch (err: any) {
      setLauncherError(err?.message || 'Unable to enter matchmaking.');
    } finally {
      setLauncherBusy(false);
    }
  };

  const handleStartOpenGroup = async () => {
    if (!launcherGame) return;
    setLauncherBusy(true);
    setLauncherError('');
    try {
      const created = await createGameRoom({
        gameId: launcherGame.id,
        mode: 'open_group',
        actor,
        difficulty,
        withBotImmediate: false,
      });
      setLauncherGame(null);
      setActiveRoomCode(created.roomCode);
    } catch (err: any) {
      setLauncherError(err?.message || 'Could not create open group match.');
    } finally {
      setLauncherBusy(false);
    }
  };

  const handleStartBotMatch = async () => {
    if (!launcherGame) return;
    setLauncherBusy(true);
    setLauncherError('');
    try {
      const created = await createGameRoom({
        gameId: launcherGame.id,
        mode: 'ai',
        actor,
        difficulty,
        withBotImmediate: true,
      });
      setLauncherGame(null);
      setActiveRoomCode(created.roomCode);
    } catch (err: any) {
      setLauncherError(err?.message || 'Could not launch AI match.');
    } finally {
      setLauncherBusy(false);
    }
  };

  const handleMatchFinish = useCallback(
    (outcome: 'win' | 'loss' | 'draw', summary: string, points: number) => {
      if (!room) return;
      const roundKey = `${room.roomCode}_${room.turnStartedAt || room.updatedAt}`;
      if (awardedKeysRef.current.has(roundKey)) return;
      awardedKeysRef.current.add(roundKey);

      const meta = getCatalogMeta(room.gameId);
      const awardMode =
        room.isBotMatch || room.mode === 'ai'
          ? 'ai'
          : room.mode === 'random'
          ? 'random'
          : 'friend';

      void awardGameResult({
        gameId: room.gameId,
        gameName: meta.name,
        mode: awardMode,
        outcome,
        pointsEarned: points,
        scoreSummary: summary,
      });

      void creditWinPointsToUser({
        actor,
        gameId: room.gameId,
        outcome,
        pointsEarned: points,
      });

      if (outcome === 'win') {
        soundFx.playWin();
        showToast(`Victory! +${points} JIT Points credited.`);
      } else if (outcome === 'draw') {
        showToast(`Match Draw! +${points} JIT Points.`);
      }
    },
    [room, actor, awardGameResult, showToast]
  );

  const handleCopyCode = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedRoom(true);
      window.setTimeout(() => setCopiedRoom(false), 1800);
    } catch {
      showToast(`Room Code: #${code}`);
    }
  };

  const handleSendChat = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!room || !chatText.trim()) return;
    const msg = chatText.trim();
    setChatText('');
    await sendRoomChatMessage(room.roomCode, actor, msg);
  };

  // ============================================================================
  // ACTIVE ROOM VIEW
  // ============================================================================
  if (activeRoomCode && room) {
    const meta = getCatalogMeta(room.gameId);
    const waitingForFriend = room.status === 'waiting' && room.seats.length < 2;
    const latestReaction = room.reactions?.[room.reactions.length - 1];
    const isViewportLockedArena =
      (room.gameId === 'tank_battle' || room.gameId === 'racing') && !waitingForFriend;

    return (
      <div className={isViewportLockedArena ? 'space-y-1.5 pb-1' : 'space-y-4 pb-8'}>
        {toastMsg && (
          <div className="fixed bottom-20 left-1/2 -translate-x-1/2 z-50 px-4 py-2.5 rounded-2xl bg-slate-900 text-white text-xs font-bold shadow-xl border border-slate-700">
            {toastMsg}
          </div>
        )}

        {/* Top Match Bar */}
        <div
          className={`bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-sm flex flex-wrap items-center justify-between gap-2 ${
            isViewportLockedArena ? 'rounded-2xl px-3 py-1.5' : 'rounded-3xl p-4 gap-3'
          }`}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={() => setActiveRoomCode(null)}
              className="p-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 transition-colors"
              title="Leave Arena"
            >
              <ArrowLeft className="w-4 h-4" />
            </button>
            <GameLogo
              gameId={room.gameId}
              className={isViewportLockedArena ? 'w-8 h-8 shrink-0' : 'w-10 h-10 shrink-0'}
            />
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-sm sm:text-base font-extrabold text-slate-900 dark:text-white truncate">
                  {meta.name}
                </h2>
                <button
                  type="button"
                  onClick={() => handleCopyCode(room.roomCode)}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 text-xs font-mono font-bold border border-blue-200 dark:border-blue-800"
                >
                  <span>#{room.roomCode}</span>
                  {copiedRoom ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                </button>
              </div>
              {!isViewportLockedArena && (
                <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                  {room.seats.map((s) => `${s.role}: ${s.name}`).join(' · ')}
                  {isTurnBasedGame && room.status === 'playing'
                    ? ` · ${turnSecondsLeft}s Turn`
                    : ''}
                </p>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            {latestReaction && Date.now() - latestReaction.createdAt < 4000 && (
              <span className="text-xs font-bold px-2 py-1 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800">
                {latestReaction.emoji} {latestReaction.senderName.split(' ')[0]}
              </span>
            )}

            {room.status === 'finished' && (
              <button
                type="button"
                onClick={() => void rematchGameRoom(room.roomCode)}
                className="px-3 py-1.5 min-h-[36px] rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold flex items-center gap-1.5 transition-colors"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Rematch</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setChatOpen((v) => !v)}
              className="px-2.5 py-1.5 min-h-[36px] rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-xs font-bold flex items-center gap-1 transition-colors"
            >
              <MessageSquare className="w-3.5 h-3.5" />
              <span>{room.chatMessages?.length || 0}</span>
            </button>

            <button
              type="button"
              onClick={handleToggleSound}
              className="p-2 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200"
              aria-label="Toggle Sound"
            >
              {soundMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
            </button>
          </div>
        </div>

        {/* Random Queue or Friend Waiting Banner */}
        {waitingForFriend ? (
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl p-6 text-center space-y-4">
            <div className="w-12 h-12 rounded-2xl bg-blue-50 dark:bg-blue-950/50 text-blue-600 flex items-center justify-center mx-auto">
              <Loader2 className="w-6 h-6 animate-spin" />
            </div>
            <div className="space-y-1">
              <h3 className="text-lg font-extrabold text-slate-900 dark:text-white">
                {room.mode === 'random'
                  ? `Finding Live Opponent (${Math.ceil(randomQueueLeftMs / 1000)}s)...`
                  : `Waiting for Friend to Join Room #${room.roomCode}`}
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {room.mode === 'random'
                  ? 'If no live player joins within 5 seconds, a Smart AI Bot joins automatically.'
                  : 'Share the 4-digit room code with your friend so they can join directly.'}
              </p>
            </div>

            <div className="flex flex-wrap items-center justify-center gap-2.5">
              <button
                type="button"
                onClick={() => handleCopyCode(room.roomCode)}
                className="px-4 py-2.5 min-h-[44px] rounded-2xl bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-white text-xs font-bold flex items-center gap-2"
              >
                <Copy className="w-4 h-4" />
                <span>Copy Code #{room.roomCode}</span>
              </button>
              <button
                type="button"
                onClick={() => void convertRoomToBotMatch(room.roomCode, room.difficulty)}
                className="px-4 py-2.5 min-h-[44px] rounded-2xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold flex items-center gap-2"
              >
                <Bot className="w-4 h-4" />
                <span>Play vs AI Bot Now</span>
              </button>
            </div>
          </div>
        ) : (
          <div
            className={`bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-sm ${
              isViewportLockedArena ? 'rounded-2xl p-2' : 'rounded-3xl p-4 sm:p-5'
            }`}
          >
            {room.gameId === 'tank_battle' && (
              <TankBattleArena room={room} actor={actor} onMatchFinish={handleMatchFinish} />
            )}
            {room.gameId === 'racing' && (
              <RacingArena room={room} actor={actor} onMatchFinish={handleMatchFinish} />
            )}
            {room.gameId === 'ludo' && (
              <LudoArena
                room={room}
                actor={actor}
                isMyTurn={isMyTurn}
                turnSecondsLeft={turnSecondsLeft}
                onMatchFinish={handleMatchFinish}
              />
            )}
            {room.gameId === 'carrom' && (
              <CarromArena
                room={room}
                actor={actor}
                isMyTurn={isMyTurn}
                turnSecondsLeft={turnSecondsLeft}
                onMatchFinish={handleMatchFinish}
              />
            )}
            {room.gameId === 'chess' && (
              <ChessArena
                room={room}
                actor={actor}
                isMyTurn={isMyTurn}
                turnSecondsLeft={turnSecondsLeft}
                onMatchFinish={handleMatchFinish}
              />
            )}
            {room.gameId === 'quiz' && (
              <QuizBattleArena
                room={room}
                actor={actor}
                turnSecondsLeft={turnSecondsLeft}
                onMatchFinish={handleMatchFinish}
              />
            )}
          </div>
        )}

        {/* Quick Reactions Bar (Hidden in Tank Battle so full arena fits cleanly without scrolling) */}
        {!isViewportLockedArena && (
          <div className="flex flex-wrap items-center justify-between gap-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl px-4 py-2.5">
            <div className="flex items-center gap-1.5">
              {QUICK_EMOJIS.map((emoji) => (
                <button
                  key={emoji}
                  type="button"
                  onClick={() => void sendRoomReactionEmoji(room.roomCode, actor, emoji)}
                  className="w-9 h-9 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-base transition-transform active:scale-90"
                >
                  {emoji}
                </button>
              ))}
            </div>
            <span className="text-[11px] font-semibold text-slate-500">
              Live Sync Connected · Room #{room.roomCode}
            </span>
          </div>
        )}

        {chatOpen && (
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h4 className="text-xs font-extrabold uppercase tracking-wider text-slate-500">
                Room #{room.roomCode} Chat
              </h4>
              <button
                type="button"
                onClick={() => setChatOpen(false)}
                className="text-slate-400 hover:text-slate-600"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="max-h-40 overflow-y-auto space-y-1.5 pr-1">
              {(room.chatMessages || []).length === 0 ? (
                <p className="text-xs text-slate-400">No messages yet. Say hello!</p>
              ) : (
                room.chatMessages.map((m) => (
                  <div key={m.id} className="text-xs">
                    <span className="font-bold text-slate-900 dark:text-white mr-1.5">
                      {m.senderName}:
                    </span>
                    <span className="text-slate-600 dark:text-slate-300">{m.text}</span>
                  </div>
                ))
              )}
            </div>
            <form onSubmit={handleSendChat} className="flex gap-2">
              <input
                type="text"
                value={chatText}
                onChange={(e) => setChatText(e.target.value)}
                placeholder="Type a message..."
                className="flex-1 px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 text-xs text-slate-900 dark:text-white outline-none"
              />
              <button
                type="submit"
                className="px-3.5 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold flex items-center gap-1"
              >
                <Send className="w-3.5 h-3.5" />
              </button>
            </form>
          </div>
        )}
      </div>
    );
  }

  // ============================================================================
  // MAIN GAMING ARENA HUB
  // ============================================================================
  return (
    <div className="space-y-5 pb-10">
      {toastMsg && (
        <div className="fixed bottom-20 left-1/2 -translate-x-1/2 z-50 px-4 py-2.5 rounded-2xl bg-slate-900 text-white text-xs font-bold shadow-xl border border-slate-700">
          {toastMsg}
        </div>
      )}

      {/* Clean Arena Header + Built-In System Self-Check */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl p-5 shadow-sm space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-2xl bg-gradient-to-br from-blue-600 to-indigo-600 text-white flex items-center justify-center shadow-sm">
              <Gamepad2 className="w-6 h-6" />
            </div>
            <div>
              <h1 className="text-xl font-extrabold text-slate-900 dark:text-white tracking-tight">
                JIT Gaming Arena
              </h1>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Real-Time Multiplayer · {actor.name} · {currentUser?.stats?.rewardPoints || 0} Points
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={() => setShowDiagDetails((v) => !v)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 text-xs font-bold"
            >
              <ShieldCheck className="w-3.5 h-3.5" />
              <span>{diagnostic.label}</span>
            </button>

            <button
              type="button"
              onClick={handleToggleSound}
              className="p-2.5 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-700 transition-colors"
              aria-label="Toggle Game Sound"
            >
              {soundMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
            </button>
          </div>
        </div>

        {showDiagDetails && (
          <div className="p-3.5 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 text-xs space-y-2">
            <div className="flex items-center justify-between font-bold text-slate-800 dark:text-slate-200">
              <span>Live Sync Project: {diagnostic.firebaseProjectId}</span>
              <span>{diagnostic.gamesVerified}/6 Modules Ready</span>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              {GAMING_CATALOG.map((g) => (
                <div key={g.id} className="flex items-center gap-1.5 text-slate-600 dark:text-slate-300">
                  <CheckCircle2
                    className={`w-3.5 h-3.5 ${
                      diagnostic.details[g.id] ? 'text-emerald-500' : 'text-rose-500'
                    }`}
                  />
                  <span>{g.name}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Quick Sub-Nav + Instant 4-Digit Room Join Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <div className="flex items-center gap-1.5 bg-slate-100 dark:bg-slate-800 p-1 rounded-2xl">
            <button
              type="button"
              onClick={() => setHubTab('games')}
              className={`px-3.5 py-2 rounded-xl text-xs font-bold transition-colors ${
                hubTab === 'games'
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-sm'
                  : 'text-slate-500 hover:text-slate-700 dark:hover:text-slate-200'
              }`}
            >
              All Games (6)
            </button>
            <button
              type="button"
              onClick={() => setHubTab('open_groups')}
              className={`px-3.5 py-2 rounded-xl text-xs font-bold transition-colors flex items-center gap-1.5 ${
                hubTab === 'open_groups'
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-sm'
                  : 'text-slate-500 hover:text-slate-700 dark:hover:text-slate-200'
              }`}
            >
              <Globe className="w-3.5 h-3.5" />
              <span>Open Group</span>
            </button>
            <button
              type="button"
              onClick={() => setHubTab('leaderboard')}
              className={`px-3.5 py-2 rounded-xl text-xs font-bold transition-colors flex items-center gap-1.5 ${
                hubTab === 'leaderboard'
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-sm'
                  : 'text-slate-500 hover:text-slate-700 dark:hover:text-slate-200'
              }`}
            >
              <Trophy className="w-3.5 h-3.5" />
              <span>Rankings</span>
            </button>
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleJoinRoomByCode(joinCodeInput);
            }}
            className="flex items-center gap-2"
          >
            <input
              type="text"
              inputMode="numeric"
              maxLength={6}
              value={joinCodeInput}
              onChange={(e) => setJoinCodeInput(e.target.value.replace(/\D/g, ''))}
              placeholder="4-digit code..."
              className="w-32 px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-mono font-bold text-slate-900 dark:text-white outline-none"
            />
            <button
              type="submit"
              disabled={!joinCodeInput || launcherBusy}
              className="px-3.5 py-2 min-h-[38px] rounded-xl bg-slate-900 dark:bg-white text-white dark:text-slate-900 text-xs font-bold disabled:opacity-45"
            >
              Join Room
            </button>
          </form>
        </div>
      </div>

      {/* TAB CONTENT */}
      {hubTab === 'leaderboard' ? (
        <LeaderboardPanel />
      ) : hubTab === 'open_groups' ? (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-extrabold text-slate-900 dark:text-white">
                Active Open Group Rooms
              </h3>
              <p className="text-xs text-slate-500">
                Join any public match immediately with one tap
              </p>
            </div>
            <button
              type="button"
              onClick={() => void refreshOpenRooms()}
              className="px-3 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 text-xs font-bold text-slate-700 dark:text-slate-200"
            >
              Refresh
            </button>
          </div>

          {loadingOpenRooms ? (
            <div className="py-10 text-center text-xs text-slate-500">
              Loading public group rooms...
            </div>
          ) : openRooms.length === 0 ? (
            <div className="py-10 text-center space-y-2">
              <p className="text-xs font-semibold text-slate-500">
                No open group rooms active right now.
              </p>
              <button
                type="button"
                onClick={() => openLauncher(GAMING_CATALOG[0], 'open_group')}
                className="px-4 py-2 rounded-xl bg-blue-600 text-white text-xs font-bold"
              >
                Host Tank Battle Open Group
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {openRooms.map((r) => {
                const gm = getCatalogMeta(r.gameId);
                return (
                  <div
                    key={r.roomCode}
                    className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 flex items-center justify-between gap-3"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <GameLogo gameId={r.gameId} className="w-10 h-10 shrink-0" />
                      <div className="min-w-0">
                        <p className="text-xs font-extrabold text-slate-900 dark:text-white truncate">
                          {gm.name} · #{r.roomCode}
                        </p>
                        <p className="text-[11px] text-slate-500 truncate">
                          Host: {r.seats[0]?.name} · {r.seats.length}/{r.maxSeats} Players
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleJoinRoomByCode(r.roomCode)}
                      className="px-3.5 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold shrink-0"
                    >
                      Join
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {GAMING_CATALOG.map((game) => (
            <div
              key={game.id}
              className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl p-5 shadow-sm flex flex-col justify-between gap-4 hover:border-blue-500/40 transition-colors"
            >
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <GameLogo gameId={game.id} className="w-12 h-12 shrink-0" />
                  <button
                    type="button"
                    onClick={() => setRulesGame(game)}
                    className="p-2 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-500 hover:text-slate-800 dark:hover:text-white"
                    title="How to Play"
                  >
                    <Info className="w-4 h-4" />
                  </button>
                </div>

                <div>
                  <h3 className="text-base font-extrabold text-slate-900 dark:text-white">
                    {game.name}
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 leading-snug">
                    {game.subtitle}
                  </p>
                  <p className="text-[11px] font-semibold text-blue-600 dark:text-blue-400 mt-2">
                    {game.playersLabel} · +{game.winPoints} Win Points
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => openLauncher(game, 'friend')}
                  className="py-2.5 px-3 min-h-[42px] rounded-2xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold flex items-center justify-center gap-1.5 transition-colors"
                >
                  <Play className="w-3.5 h-3.5" />
                  <span>Play Multiplayer</span>
                </button>
                <button
                  type="button"
                  onClick={() => openLauncher(game, 'ai')}
                  className="py-2.5 px-3 min-h-[42px] rounded-2xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-white text-xs font-bold flex items-center justify-center gap-1.5 transition-colors"
                >
                  <Bot className="w-3.5 h-3.5" />
                  <span>vs AI Bot</span>
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* UNIFIED 4-MODE LAUNCHER MODAL */}
      {launcherGame && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl p-5 shadow-2xl space-y-4 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <GameLogo gameId={launcherGame.id} className="w-10 h-10 shrink-0" />
                <div>
                  <h3 className="text-base font-extrabold text-slate-900 dark:text-white">
                    {launcherGame.name}
                  </h3>
                  <p className="text-xs text-slate-500">Choose match mode & launch live</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setLauncherGame(null)}
                className="p-2 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-500"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* 4 Mode Selector */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {(
                [
                  { id: 'friend', label: 'With Friend', icon: UserPlus },
                  { id: 'random', label: 'Random', icon: Sparkles },
                  { id: 'open_group', label: 'Open Group', icon: Users },
                  { id: 'ai', label: 'AI Bot', icon: Bot },
                ] as const
              ).map((item) => {
                const Icon = item.icon;
                const active = launcherMode === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setLauncherMode(item.id);
                      setLauncherError('');
                    }}
                    className={`p-2.5 rounded-2xl border text-xs font-bold flex flex-col items-center gap-1 transition-colors ${
                      active
                        ? 'bg-blue-600 text-white border-blue-600'
                        : 'bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-slate-700'
                    }`}
                  >
                    <Icon className="w-4 h-4" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </div>

            {launcherError && (
              <div className="p-3 rounded-2xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs font-semibold text-rose-700 dark:text-rose-300">
                {launcherError}
              </div>
            )}

            {/* Mode Content */}
            {launcherMode === 'friend' && (
              <div className="space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    disabled={launcherBusy}
                    onClick={handleCreateFriendRoom}
                    className="py-3 px-4 min-h-[46px] rounded-2xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold flex items-center justify-center gap-2"
                  >
                    {launcherBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
                    <span>Create 4-Digit Room</span>
                  </button>

                  <div className="flex gap-1.5">
                    <input
                      type="text"
                      inputMode="numeric"
                      maxLength={6}
                      value={joinCodeInput}
                      onChange={(e) => setJoinCodeInput(e.target.value.replace(/\D/g, ''))}
                      placeholder="Room #..."
                      className="flex-1 min-w-0 px-3 py-2 rounded-2xl bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-mono font-bold text-slate-900 dark:text-white outline-none"
                    />
                    <button
                      type="button"
                      disabled={launcherBusy || !joinCodeInput}
                      onClick={() => void handleJoinRoomByCode()}
                      className="px-3.5 py-2 rounded-2xl bg-slate-900 dark:bg-white text-white dark:text-slate-900 text-xs font-bold disabled:opacity-45"
                    >
                      Join
                    </button>
                  </div>
                </div>

                {/* Quick Invite Friend */}
                <div className="space-y-2 pt-2 border-t border-slate-200 dark:border-slate-800">
                  <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                    Quick Invite Friends
                  </p>
                  {realFriends.length === 0 ? (
                    <p className="text-xs text-slate-500">
                      Add friends from Campus Directory or share your 4-digit room code directly.
                    </p>
                  ) : (
                    <div className="max-h-40 overflow-y-auto space-y-2 pr-1">
                      {realFriends.map((fr) => (
                        <div
                          key={fr.id}
                          className="flex items-center justify-between gap-2 p-2.5 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700"
                        >
                          <span className="text-xs font-bold text-slate-800 dark:text-slate-100 truncate">
                            {fr.fullName}
                          </span>
                          <button
                            type="button"
                            disabled={launcherBusy}
                            onClick={() => void handleInviteFriendToGame(fr)}
                            className="px-3 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-[11px] font-bold shrink-0"
                          >
                            {invitedFriendId === fr.id ? 'Inviting...' : 'Invite & Play'}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {launcherMode === 'random' && (
              <div className="space-y-4">
                <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                  Joins a live matchmaking queue for up to <strong>5 seconds</strong>. If another JIT player is searching, you pair instantly — otherwise a Smart AI Bot steps in automatically so the match never stalls.
                </p>
                <button
                  type="button"
                  disabled={launcherBusy}
                  onClick={handleStartRandomQueue}
                  className="w-full py-3 min-h-[46px] rounded-2xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold flex items-center justify-center gap-2"
                >
                  {launcherBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Sparkles className="w-4 h-4" />}
                  <span>Find Live Opponent (5s Queue)</span>
                </button>
              </div>
            )}

            {launcherMode === 'open_group' && (
              <div className="space-y-3">
                <button
                  type="button"
                  disabled={launcherBusy}
                  onClick={handleStartOpenGroup}
                  className="w-full py-3 min-h-[46px] rounded-2xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold flex items-center justify-center gap-2"
                >
                  <Users className="w-4 h-4" />
                  <span>Host Public Open Group Match</span>
                </button>

                <div className="space-y-2 max-h-44 overflow-y-auto">
                  {openRooms.length === 0 ? (
                    <p className="text-xs text-slate-500 text-center py-2">
                      No open {launcherGame.name} rooms yet — host one above!
                    </p>
                  ) : (
                    openRooms.map((r) => (
                      <div
                        key={r.roomCode}
                        className="flex items-center justify-between p-2.5 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700"
                      >
                        <div className="text-xs">
                          <span className="font-bold text-slate-900 dark:text-white">
                            Room #{r.roomCode}
                          </span>
                          <span className="text-slate-500 ml-2">
                            by {r.seats[0]?.name} ({r.seats.length}/{r.maxSeats})
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleJoinRoomByCode(r.roomCode)}
                          className="px-3 py-1.5 rounded-xl bg-emerald-600 text-white text-xs font-bold"
                        >
                          Join
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}

            {launcherMode === 'ai' && (
              <div className="space-y-4">
                <div className="grid grid-cols-3 gap-2">
                  {(['easy', 'medium', 'hard'] as GamingDifficulty[]).map((lvl) => (
                    <button
                      key={lvl}
                      type="button"
                      onClick={() => setDifficulty(lvl)}
                      className={`py-2.5 rounded-2xl border text-xs font-bold capitalize transition-colors ${
                        difficulty === lvl
                          ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-900 border-slate-900 dark:border-white'
                          : 'bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-slate-700'
                      }`}
                    >
                      {lvl}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  disabled={launcherBusy}
                  onClick={handleStartBotMatch}
                  className="w-full py-3 min-h-[46px] rounded-2xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold flex items-center justify-center gap-2"
                >
                  {launcherBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Bot className="w-4 h-4" />}
                  <span>Start Match vs Smart AI Bot</span>
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* HOW TO PLAY MODAL */}
      {rulesGame && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl p-5 shadow-2xl space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <HelpCircle className="w-5 h-5 text-blue-600" />
                <h3 className="text-base font-extrabold text-slate-900 dark:text-white">
                  How to Play {rulesGame.name}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setRulesGame(null)}
                className="p-2 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-500"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <ul className="space-y-2 text-xs text-slate-600 dark:text-slate-300 leading-relaxed list-disc pl-4">
              {rulesGame.instructions.map((line, i) => (
                <li key={i}>{line}</li>
              ))}
            </ul>
            <button
              type="button"
              onClick={() => {
                const gm = rulesGame;
                setRulesGame(null);
                openLauncher(gm, 'friend');
              }}
              className="w-full py-3 rounded-2xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold"
            >
              Play {rulesGame.name} Now
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
