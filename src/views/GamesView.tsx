/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * JIT GROUP - Upgraded Multiplayer & Solo Gaming Arena
 * 7 Interactive Games: Ludo, Tic Tac Toe, Quiz Battle, Chess, Snake & Ladder, Carrom, and Lucky Spin Wheel.
 * Features: Real rule validation, AI difficulty modes, 4-digit room multiplayer, live chat,
 * voice/video calls, Web Audio FX, and live Firebase JIT Points + Global Leaderboard.
 */

import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { useAuth } from '../context/AuthContext';
import { useSocial } from '../context/SocialContext';
import { GameId, NavTab, UserProfile } from '../types';
import {
  GameMode,
  AIDifficulty,
  MultiplayerRoom,
  InGameChatMessage,
  TruthAndDareState,
  CarromSyncedState,
  QuizSyncedState,
  SpinSyncedState,
  TankBattleSyncedState,
} from '../types/multiplayer';
import { APP_CONFIG } from '../constants/branding';
import { multiplayerSocket } from '../services/multiplayerSocket';
import {
  auth,
  isSameUserId,
  isBotPlayerId,
  resolveTurnIndexFromUid,
  subscribeToFirebaseAuthState,
  createFirestoreGameRoom,
  joinFirestoreGameRoom,
  quickMatchFirestoreRoom,
  releasePublicQueueSlotIfOwner,
  leaveMatchmakingQueue,
  releasePreviousHostedRoom,
  startFirestoreGameRoom,
  rematchFirestoreGameRoom,
  sendFirestoreRoomChat,
  sendFirestoreRoomReaction,
  hostUpdateRoomModeration,
  hostRotateRoomPlayers,
  kickOrLeaveFirestoreRoom,
  fetchFirestoreGameRoomByCode,
  sendGameInviteToFriend,
  activateDemoOpponentInRoom,
  pushFirestoreQuizAnswer,
  buildDefaultTankBotsMap,
} from '../lib/firebase';
import {
  getPieceColor,
  getLegalMovesForSquare,
  applyChessMoveToBoard,
  getChessGameStatus,
  getChessAIMove,
  ChessMove,
  pickShuffledQuizQuestions,
  getQuizAIMove,
  QuizQuestion,
  ludoLocalToGlobal,
  LUDO_SAFE_GLOBAL_INDICES,
  getLegalLudoTokenIndices,
  chooseLudoAIToken,
} from '../services/gameAIEngine';
import { fetchAiQuizRound } from '../services/aiClient';
import { soundFx } from '../utils/soundFx';

import { GameModeSelectModal } from '../components/games/GameModeSelectModal';
import { RoomLobbyModal } from '../components/games/RoomLobbyModal';
import { InGameChatDrawer } from '../components/games/InGameChatDrawer';
import { InGameCallOverlay } from '../components/games/InGameCallOverlay';
import { GameActionBar } from '../components/games/GameActionBar';
import { InGameVoiceHud } from '../components/games/InGameVoiceHud';
import {
  FloatingReactionsOverlay,
  FloatingReactionItem,
  QuickReactionBar,
} from '../components/games/FloatingReactionsOverlay';
import { MatchmakingQueueModal } from '../components/games/MatchmakingQueueModal';
import { HostRoomControlPanel } from '../components/games/HostRoomControlPanel';
import { TruthAndDareGame } from '../components/games/TruthAndDareGame';
import { GameLogo } from '../components/games/GameLogo';
import { TicTacToeGame } from '../components/games/TicTacToeGame';
import { LudoBoard, LUDO_COLORS } from '../components/games/LudoBoard';
import { CarromBoard } from '../components/games/CarromBoard';
import { SpinWheelGame } from '../components/games/SpinWheelGame';
import { TankBattleGame } from '../components/games/TankBattleGame';
import { LeaderboardPanel } from '../components/games/LeaderboardPanel';
import { useRoomVoiceChat } from '../hooks/useRoomVoiceChat';
import { useMultiplayerRoom } from '../hooks/useMultiplayerRoom';

import {
  Gamepad2,
  Trophy,
  RotateCcw,
  Sparkles,
  Info,
  X,
  Bot,
  Timer,
  ChevronRight,
  Wifi,
  WifiOff,
  Volume2,
  VolumeX,
  Crown,
  Loader2,
} from 'lucide-react';

interface GamesViewProps {
  onNavigate: (tab: NavTab) => void;
}

const INITIAL_CHESS_BOARD: (string | null)[][] = [
  ['♜', '♞', '♝', '♛', '♚', '♝', '♞', '♜'],
  ['♟', '♟', '♟', '♟', '♟', '♟', '♟', '♟'],
  [null, null, null, null, null, null, null, null],
  [null, null, null, null, null, null, null, null],
  [null, null, null, null, null, null, null, null],
  [null, null, null, null, null, null, null, null],
  ['♙', '♙', '♙', '♙', '♙', '♙', '♙', '♙'],
  ['♖', '♘', '♗', '♕', '♔', '♗', '♘', '♖'],
];

const SL_SNAKES: Record<number, number> = { 98: 28, 62: 19, 47: 26, 29: 9 };
const SL_LADDERS: Record<number, number> = { 4: 14, 21: 42, 51: 67, 72: 91 };

function getSlCenterPct(squareNum: number): { x: number; y: number } {
  const zeroBased = squareNum - 1;
  const rowFromBottom = Math.floor(zeroBased / 10);
  const colInRow = zeroBased % 10;
  const visualCol = rowFromBottom % 2 === 0 ? colInRow : 9 - colInRow;
  const visualRow = 9 - rowFromBottom;
  return {
    x: visualCol * 10 + 5,
    y: visualRow * 10 + 5,
  };
}

export const GamesView: React.FC<GamesViewProps> = ({ onNavigate }) => {
  const { currentUser, registeredProfiles, awardGameResult } = useAuth();
  const { friendIds, friendRequestPeers, pendingGameInvite, clearPendingGameInvite } = useSocial();
  const [invitingFriendId, setInvitingFriendId] = useState<string | null>(null);

  // Top-level navigation inside Games Hub
  const [subView, setSubView] = useState<'play' | 'leaderboard'>('play');
  const [soundMuted, setSoundMuted] = useState(false);
  const [rewardBanner, setRewardBanner] = useState<string | null>(null);

  // Selected Game & Multiplayer Mode State
  const [selectedGame, setSelectedGame] = useState<GameId>('tictactoe');
  const [gameMode, setGameMode] = useState<GameMode>('ai');
  const [aiDifficulty, setAiDifficulty] = useState<AIDifficulty>('medium');
  const [isModeSelectOpen, setIsModeSelectOpen] = useState(false);
  const [isLobbyOpen, setIsLobbyOpen] = useState(false);
  const [isMatchmakingOpen, setIsMatchmakingOpen] = useState(false);
  const [isHostPanelOpen, setIsHostPanelOpen] = useState(false);
  const [isChatOpen, setIsChatOpen] = useState(false);
  const [instructionsGame, setInstructionsGame] = useState<GameId | null>(null);

  // Room state
  const [currentRoom, setCurrentRoom] = useState<MultiplayerRoom | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [gameStarted, setGameStarted] = useState(false);
  const currentRoomRef = useRef<MultiplayerRoom | null>(null);
  const seenReactionIdsRef = useRef<Set<string>>(new Set());
  const lastStartIdRef = useRef<string | null>(null);
  const prevRoomStatusRef = useRef<string | null>(null);
  const prevRoomStartedRef = useRef<boolean>(false);
  const lastMatchToastRoomRef = useRef<string | null>(null);
  const isChatOpenRef = useRef<boolean>(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [isRoomSubmitting, setIsRoomSubmitting] = useState(false);
  const [socketConnected, setSocketConnected] = useState(false);
  const [tankLiveSyncStatus, setTankLiveSyncStatus] = useState<{
    activeTanks: number;
    expectedTanks: number;
  }>({ activeTanks: 1, expectedTanks: 2 });

  // Floating Emoji Reactions & Truth & Dare state
  const [floatingReactions, setFloatingReactions] = useState<FloatingReactionItem[]>([]);
  const [truthDareState, setTruthDareState] = useState<TruthAndDareState | null>(null);

  useEffect(() => {
    isChatOpenRef.current = isChatOpen;
  }, [isChatOpen]);

  const [fbAuthUid, setFbAuthUid] = useState<string | null>(() => auth.currentUser?.uid || null);
  useEffect(() => {
    const unsub = subscribeToFirebaseAuthState((fbUser) => {
      setFbAuthUid(fbUser?.uid || null);
    });
    return () => unsub();
  }, []);

  const guestPlayerId = useMemo(() => {
    if (typeof window === 'undefined') return 'usr_jit_guest_001';
    const existing = window.sessionStorage.getItem('jit_guest_player_id');
    if (existing && existing.length >= 8) return existing;
    const generated = `usr_guest_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    window.sessionStorage.setItem('jit_guest_player_id', generated);
    return generated;
  }, []);

  const activePlayer = useMemo(
    () => ({
      id: currentUser?.id || fbAuthUid || guestPlayerId,
      name: currentUser?.fullName || 'Campus Guest',
      avatar: currentUser?.avatarUrl || APP_CONFIG.logoUrl,
    }),
    [currentUser?.id, currentUser?.fullName, currentUser?.avatarUrl, fbAuthUid, guestPlayerId]
  );

  const friendsList = useMemo(() => {
    const byId = new Map<string, UserProfile>();
    [...registeredProfiles, ...friendRequestPeers].forEach((u) => {
      if (u?.id && u.id !== currentUser?.id && u.id !== activePlayer.id && !byId.has(u.id)) {
        byId.set(u.id, u);
      }
    });
    const friendSet = new Set(friendIds);
    return Array.from(byId.values()).sort((a, b) => {
      const af = friendSet.has(a.id) ? 0 : 1;
      const bf = friendSet.has(b.id) ? 0 : 1;
      if (af !== bf) return af - bf;
      return a.fullName.localeCompare(b.fullName);
    });
  }, [registeredProfiles, friendRequestPeers, friendIds, currentUser?.id, activePlayer.id]);

  const activePlayerIdRef = useRef<string>(activePlayer.id);
  useEffect(() => {
    activePlayerIdRef.current = activePlayer.id;
  }, [activePlayer.id]);

  const activePlayerRef = useRef(activePlayer);
  activePlayerRef.current = activePlayer;

  const selectedGameRef = useRef<GameId>(selectedGame);
  useEffect(() => {
    selectedGameRef.current = selectedGame;
  }, [selectedGame]);

  const gameModeRef = useRef<GameMode>(gameMode);
  useEffect(() => {
    gameModeRef.current = gameMode;
  }, [gameMode]);

  useEffect(() => {
    currentRoomRef.current = currentRoom;
  }, [currentRoom]);

  const isRoomHost = Boolean(currentRoom && isSameUserId(currentRoom.hostId, activePlayer.id));
  const isRoomMatchStarted = useCallback((room: MultiplayerRoom | null | undefined): boolean => {
    if (!room) return false;
    if (
      room.status === 'active' ||
      room.status === 'playing' ||
      room.status === 'in_game' ||
      room.isOpenGroup
    ) {
      return true;
    }
    const hasPlayer2 = Boolean(
      (room.guestId && room.guestId.trim().length > 0) ||
        (room.player2Id && room.player2Id.trim().length > 0) ||
        (room.player2 && room.player2.trim().length > 0) ||
        room.players.length >= 2
    );
    if (hasPlayer2 && (room.isPublicMatch || room.maxPlayers <= 2)) {
      return true;
    }
    if (room.players.length >= room.maxPlayers && room.maxPlayers > 0) {
      return true;
    }
    return false;
  }, []);
  const isWaitingSpectator = Boolean(
    currentRoom && (currentRoom.waitingPlayers || []).some((p) => isSameUserId(p.id, activePlayer.id))
  );
  const isSeatedActivePlayer = Boolean(
    !currentRoom || currentRoom.players.some((p) => isSameUserId(p.id, activePlayer.id))
  );

  const {
    firebaseAuthUid,
    turnSecondsLeft,
    isHumanTurnTimerActive,
    isAuthorizedTurnActor,
    attachRoomSubscription,
    detachRoomSubscription,
    resetMoveTracking,
    recordMoveSeq,
    broadcastRoomMove,
    submitQuizAnswer,
  } = useMultiplayerRoom({
    activePlayerId: activePlayer.id,
    currentRoomRef,
    setCurrentRoom,
  });
  const isHostMutedMyVoice = Boolean(
    currentRoom && (currentRoom.mutedVoiceIds || []).some((id) => isSameUserId(id, activePlayer.id))
  );
  const isHostMutedMyChat = Boolean(
    currentRoom && (currentRoom.mutedChatIds || []).some((id) => isSameUserId(id, activePlayer.id))
  );
  const allRoomParticipants = useMemo(
    () =>
      currentRoom
        ? [...currentRoom.players, ...(currentRoom.waitingPlayers || [])]
        : [],
    [currentRoom]
  );

  // In-Game Chat & Call state
  const [chatMessages, setChatMessages] = useState<InGameChatMessage[]>([]);
  const [unreadChatCount, setUnreadChatCount] = useState(0);
  const [mutedPlayerIds, setMutedPlayerIds] = useState<string[]>([]);
  const [activeCallType, setActiveCallType] = useState<'voice' | 'video' | null>(null);

  const resolvedRoomRole: 'P1' | 'P2' | undefined = useMemo(() => {
    if (!currentRoom) return undefined;
    const p1Id = currentRoom.player1Id || currentRoom.hostId || currentRoom.players[0]?.id || '';
    if (p1Id && isSameUserId(activePlayer.id, p1Id)) return 'P1';
    const p2Id = currentRoom.player2Id || currentRoom.guestId || currentRoom.players[1]?.id || '';
    if (p2Id && isSameUserId(activePlayer.id, p2Id)) return 'P2';
    const normName = (v?: string) => (v || '').trim().toLowerCase();
    const myName = normName(activePlayer.name);
    const p1Name = normName(currentRoom.player1Name || currentRoom.players[0]?.name);
    const p2Name = normName(currentRoom.player2Name || currentRoom.players[1]?.name);
    if (myName && p1Name && myName === p1Name && p1Name !== p2Name) return 'P1';
    if (myName && p2Name && myName === p2Name && p1Name !== p2Name) return 'P2';
    return isSameUserId(currentRoom.hostId, activePlayer.id) ? 'P1' : 'P2';
  }, [currentRoom, activePlayer.id, activePlayer.name]);

  // Real-time WebRTC Live Voice Chat HUD (available to both active players & waiting seat spectators!)
  const voiceChat = useRoomVoiceChat({
    roomCode: currentRoom?.roomCode,
    localPlayer: activePlayer,
    localRole: resolvedRoomRole,
    enabled: subView === 'play',
    isHostMutedMic: isHostMutedMyVoice,
    hostMutedVoiceIds: currentRoom?.mutedVoiceIds || [],
  });

  // Match award duplicate guard & AI turn-execution locks
  const awardedMatchRef = useRef<Record<string, boolean>>({});
  const botTurnLockRef = useRef<string | null>(null);
  const quizBotLockRef = useRef<string | null>(null);
  const aiTimersRef = useRef<number[]>([]);
  const rollTimersRef = useRef<number[]>([]);
  const ludoRollIntervalRef = useRef<number | null>(null);
  const slRollIntervalRef = useRef<number | null>(null);

  const registerAiTimer = useCallback((fn: () => void, ms: number) => {
    const id = window.setTimeout(fn, ms);
    aiTimersRef.current.push(id);
    return id;
  }, []);

  const registerRollTimer = useCallback((fn: () => void, ms: number) => {
    const id = window.setTimeout(fn, ms);
    rollTimersRef.current.push(id);
    return id;
  }, []);

  const clearRollTimers = useCallback(() => {
    rollTimersRef.current.forEach((id) => window.clearTimeout(id));
    rollTimersRef.current = [];
    if (ludoRollIntervalRef.current !== null) {
      window.clearInterval(ludoRollIntervalRef.current);
      ludoRollIntervalRef.current = null;
    }
    if (slRollIntervalRef.current !== null) {
      window.clearInterval(slRollIntervalRef.current);
      slRollIntervalRef.current = null;
    }
  }, []);

  const clearAiTimers = useCallback(() => {
    aiTimersRef.current.forEach((id) => window.clearTimeout(id));
    aiTimersRef.current = [];
    botTurnLockRef.current = null;
    quizBotLockRef.current = null;
  }, []);

  useEffect(() => {
    return () => {
      clearAiTimers();
      clearRollTimers();
    };
  }, [clearAiTimers, clearRollTimers]);

  const spawnFloatingReaction = useCallback((id: string, emoji: string, senderName: string) => {
    if (seenReactionIdsRef.current.has(id)) return;
    seenReactionIdsRef.current.add(id);
    if (seenReactionIdsRef.current.size > 120) {
      const oldest = seenReactionIdsRef.current.values().next().value;
      if (oldest) seenReactionIdsRef.current.delete(oldest);
    }
    const leftPct = 14 + Math.floor(Math.random() * 70);
    setFloatingReactions((prev) => [...prev.slice(-16), { id, emoji, senderName, leftPct }]);
    window.setTimeout(() => {
      setFloatingReactions((prev) => prev.filter((item) => item.id !== id));
    }, 2500);
  }, []);

  const showRewardToast = useCallback((msg: string) => {
    setRewardBanner(msg);
    window.setTimeout(() => {
      setRewardBanner((prev) => (prev === msg ? null : prev));
    }, 4500);
  }, []);

  const triggerGameAward = useCallback(
    async (
      matchKey: string,
      params: {
        gameId: GameId;
        gameName: string;
        mode: GameMode | 'solo';
        outcome: 'win' | 'loss' | 'draw' | 'spin';
        pointsEarned: number;
        scoreSummary: string;
      }
    ) => {
      if (params.outcome !== 'spin') {
        if (awardedMatchRef.current[matchKey]) return;
        awardedMatchRef.current[matchKey] = true;
      }
      const firestoreSafeMode: 'ai' | 'friend' | 'random' | 'solo' =
        params.mode === 'open_group' ? 'friend' : params.mode;
      const res = await awardGameResult({
        ...params,
        mode: firestoreSafeMode,
      });
      if (res.success && res.pointsAdded > 0) {
        showRewardToast(
          `+${res.pointsAdded} JIT Points earned in ${params.gameName}! Balance: ${res.newTotal} Pts`
        );
      }
    },
    [awardGameResult, showRewardToast]
  );

  const handleTicTacToeAward = useCallback(
    (params: {
      gameId: GameId;
      gameName: string;
      mode: GameMode | 'solo';
      outcome: 'win' | 'loss' | 'draw';
      pointsEarned: number;
      scoreSummary: string;
    }) => {
      awardedMatchRef.current.tictactoe = false;
      void triggerGameAward('tictactoe', params);
    },
    [triggerGameAward]
  );

  // --------------------------------------------------------------------------
  // GAME 2: LUDO STATE (4 players x 4 tokens each: -1=yard, 0..55=track, 56=home)
  // --------------------------------------------------------------------------
  const [ludoTokens, setLudoTokens] = useState<number[][]>([
    [-1, -1, -1, -1],
    [-1, -1, -1, -1],
    [-1, -1, -1, -1],
    [-1, -1, -1, -1],
  ]);
  const [ludoTurn, setLudoTurn] = useState<0 | 1 | 2 | 3>(0);
  const [ludoDice, setLudoDice] = useState(6);
  const [ludoRolling, setLudoRolling] = useState(false);
  const [ludoPhase, setLudoPhase] = useState<'roll' | 'select' | 'finished'>('roll');
  const [ludoLegalTokens, setLudoLegalTokens] = useState<number[]>([]);
  const [ludoConsecutiveSixes, setLudoConsecutiveSixes] = useState(0);
  const [ludoWinner, setLudoWinner] = useState<number | null>(null);
  const [ludoLog, setLudoLog] = useState<string[]>([
    'Roll 6 to bring a Red token out of the yard!',
  ]);
  const ludoStateRef = useRef({
    tokens: [
      [-1, -1, -1, -1],
      [-1, -1, -1, -1],
      [-1, -1, -1, -1],
      [-1, -1, -1, -1],
    ],
    turn: 0 as 0 | 1 | 2 | 3,
    dice: 6,
    phase: 'roll' as 'roll' | 'select' | 'finished',
    legalTokens: [] as number[],
    consecutiveSixes: 0,
    winner: null as number | null,
    log: ['Roll 6 to bring a Red token out of the yard!'],
  });
  ludoStateRef.current = {
    tokens: ludoTokens,
    turn: ludoTurn,
    dice: ludoDice,
    phase: ludoPhase,
    legalTokens: ludoLegalTokens,
    consecutiveSixes: ludoConsecutiveSixes,
    winner: ludoWinner,
    log: ludoLog,
  };

  // --------------------------------------------------------------------------
  // GAME 3: QUIZ BATTLE STATE (70% Computer Science / 30% General Trivia)
  // --------------------------------------------------------------------------
  const [quizSeed, setQuizSeed] = useState<number>(() => Math.floor(100000 + Math.random() * 899999));
  const [quizQuestions, setQuizQuestions] = useState<QuizQuestion[]>(() =>
    pickShuffledQuizQuestions(10)
  );
  const [quizIndex, setQuizIndex] = useState(0);
  const [quizScore, setQuizScore] = useState(0);
  const [quizAiScore, setQuizAiScore] = useState(0);
  const [quizMultiplayerScores, setQuizMultiplayerScores] = useState<Record<string, number>>({});
  const [quizAnswersByQ, setQuizAnswersByQ] = useState<Record<number, Record<string, number | null>>>({});
  const [selectedOption, setSelectedOption] = useState<number | null>(null);
  const [quizFinished, setQuizFinished] = useState(false);
  const [quizTimer, setQuizTimer] = useState(15);
  const [quizSource, setQuizSource] = useState<'ai' | 'curated-70-30'>('curated-70-30');
  const [quizLoadingAi, setQuizLoadingAi] = useState(false);
  const seenQuizPromptsRef = useRef<string[]>([]);
  const quizStateRef = useRef({
    questions: quizQuestions,
    index: quizIndex,
    score: quizScore,
    multiplayerScores: quizMultiplayerScores,
    answersByQ: quizAnswersByQ,
    finished: quizFinished,
    seed: quizSeed,
    source: quizSource,
  });
  quizStateRef.current = {
    questions: quizQuestions,
    index: quizIndex,
    score: quizScore,
    multiplayerScores: quizMultiplayerScores,
    answersByQ: quizAnswersByQ,
    finished: quizFinished,
    seed: quizSeed,
    source: quizSource,
  };

  // --------------------------------------------------------------------------
  // GAME 4: CHESS STATE
  // --------------------------------------------------------------------------
  const [chessBoard, setChessBoard] = useState<(string | null)[][]>(() =>
    INITIAL_CHESS_BOARD.map((row) => [...row])
  );
  const [selectedSquare, setSelectedSquare] = useState<[number, number] | null>(null);
  const [chessTurn, setChessTurn] = useState<'white' | 'black'>('white');
  const [chessStatus, setChessStatus] = useState<'active' | 'check' | 'checkmate' | 'stalemate'>(
    'active'
  );
  const [chessWinner, setChessWinner] = useState<'white' | 'black' | 'draw' | null>(null);
  const [chessAiThinking, setChessAiThinking] = useState(false);
  const [chessLastMove, setChessLastMove] = useState<{
    from: [number, number];
    to: [number, number];
    piece: string;
    captured: string | null;
  } | null>(null);
  const [chessCapturedPieces, setChessCapturedPieces] = useState<{ white: string[]; black: string[] }>({
    white: [],
    black: [],
  });
  const [chessMoveLog, setChessMoveLog] = useState<string[]>([
    'Match initialized. White to move first.',
  ]);
  const chessStateRef = useRef({
    board: chessBoard,
    turn: chessTurn,
    winner: chessWinner,
    capturedPieces: chessCapturedPieces,
    moveLog: chessMoveLog,
  });
  chessStateRef.current = {
    board: chessBoard,
    turn: chessTurn,
    winner: chessWinner,
    capturedPieces: chessCapturedPieces,
    moveLog: chessMoveLog,
  };

  const validChessMoves = useMemo<ChessMove[]>(() => {
    if (!selectedSquare || chessStatus === 'checkmate' || chessStatus === 'stalemate') return [];
    return getLegalMovesForSquare(chessBoard, selectedSquare[0], selectedSquare[1], chessTurn);
  }, [chessBoard, selectedSquare, chessTurn, chessStatus]);

  // --------------------------------------------------------------------------
  // GAME 5: SNAKE & LADDER STATE
  // --------------------------------------------------------------------------
  const [slPositions, setSlPositions] = useState<{ p1: number; p2: number }>({ p1: 1, p2: 1 });
  const [slTurn, setSlTurn] = useState<'p1' | 'p2'>('p1');
  const [slDice, setSlDice] = useState(1);
  const [slRolling, setSlRolling] = useState(false);
  const [slFinished, setSlFinished] = useState(false);
  const [slMessage, setSlMessage] = useState<string>('Your turn (Blue 📍). Roll the die to start!');
  const slStateRef = useRef({
    positions: { p1: 1, p2: 1 },
    turn: 'p1' as 'p1' | 'p2',
    finished: false,
  });
  slStateRef.current = { positions: slPositions, turn: slTurn, finished: slFinished };

  // --------------------------------------------------------------------------
  // GAME 6, 7 & 9: CARROM, LUCKY SPIN & TANK BATTLE 2D SYNCED STATE
  // --------------------------------------------------------------------------
  const [carromSyncedState, setCarromSyncedState] = useState<CarromSyncedState | null>(null);
  const [spinSyncedState, setSpinSyncedState] = useState<SpinSyncedState | null>(null);
  const [tankSyncedState, setTankSyncedState] = useState<TankBattleSyncedState | null>(null);

  // Ludo Seat Mapping: 2-player online rooms use Red (0) vs Yellow (2) opposite corners!
  const ludoInactiveSeats = useMemo<number[]>(() => {
    if (gameMode === 'ai' || !currentRoom) return [];
    const count = currentRoom.players.length;
    if (count <= 2) return [1, 3];
    if (count === 3) return [3];
    return [];
  }, [gameMode, currentRoom]);

  const myLudoSeat = useMemo<0 | 1 | 2 | 3>(() => {
    if (gameMode === 'ai' || !currentRoom) return 0;
    const idx = currentRoom.players.findIndex((p) => isSameUserId(p.id, activePlayer.id));
    if (idx >= 0) {
      if (currentRoom.players.length <= 2) return idx === 0 ? 0 : 2;
      return (idx % 4) as 0 | 1 | 2 | 3;
    }
    if (isSameUserId(currentRoom.guestId || currentRoom.player2Id, activePlayer.id)) return 2;
    return 0;
  }, [gameMode, currentRoom, activePlayer.id]);

  const getNextActiveLudoTurn = useCallback(
    (cur: 0 | 1 | 2 | 3): 0 | 1 | 2 | 3 => {
      if (gameMode === 'ai' || !currentRoom) {
        return (((cur + 1) % 4) as 0 | 1 | 2 | 3);
      }
      const count = currentRoom.players.length;
      if (count <= 2) {
        return cur === 0 ? 2 : 0;
      }
      if (count === 3) {
        return cur === 0 ? 1 : cur === 1 ? 2 : 0;
      }
      return (((cur + 1) % 4) as 0 | 1 | 2 | 3);
    },
    [gameMode, currentRoom]
  );

  // --------------------------------------------------------------------------
  // Reset helpers
  // --------------------------------------------------------------------------

  const resetLudo = useCallback(
    (sync = true) => {
      clearAiTimers();
      clearRollTimers();
      awardedMatchRef.current.ludo = false;
      const fresh = [
        [-1, -1, -1, -1],
        [-1, -1, -1, -1],
        [-1, -1, -1, -1],
        [-1, -1, -1, -1],
      ];
      const freshLog = ['Match reset! Roll 6 to bring a Red token out of the yard.'];
      ludoStateRef.current = {
        tokens: fresh,
        turn: 0,
        dice: 6,
        phase: 'roll',
        legalTokens: [],
        consecutiveSixes: 0,
        winner: null,
        log: freshLog,
      };
      setLudoTokens(fresh);
      setLudoTurn(0);
      setLudoDice(6);
      setLudoRolling(false);
      setLudoPhase('roll');
      setLudoLegalTokens([]);
      setLudoConsecutiveSixes(0);
      setLudoWinner(null);
      setLudoLog(freshLog);
      if (sync && currentRoomRef.current) {
        const room = currentRoomRef.current;
        const resetState = {
          tokens: fresh,
          turn: 0,
          dice: 6,
          diceValue: 6,
          phase: 'roll',
          canRoll: true,
          canMove: false,
          legalTokens: [],
          consecutiveSixes: 0,
          log: freshLog,
          winner: null,
        };
        multiplayerSocket.rematchGame(room.roomCode, resetState);
        rematchFirestoreGameRoom(room.roomCode, resetState, room.players[0]?.id || room.hostId).catch(() => {});
      }
    },
    [clearAiTimers, clearRollTimers]
  );

  const loadAiQuizQuestions = useCallback(
    async (difficulty: AIDifficulty = aiDifficulty) => {
      setQuizLoadingAi(true);
      try {
        const res = await fetchAiQuizRound({
          count: 10,
          difficulty,
          excludeQuestions: seenQuizPromptsRef.current.slice(-30),
        });
        if (res.questions.length > 0) {
          seenQuizPromptsRef.current = [
            ...seenQuizPromptsRef.current,
            ...res.questions.map((q) => q.q),
          ].slice(-40);
          setQuizQuestions(res.questions);
          setQuizSource(res.source);
          setQuizIndex(0);
          setQuizScore(0);
          setQuizAiScore(0);
          setQuizMultiplayerScores({});
          setQuizAnswersByQ({});
          setSelectedOption(null);
          setQuizFinished(false);
          setQuizTimer(15);

          if (currentRoomRef.current && gameModeRef.current !== 'ai') {
            const syncedQuiz: QuizSyncedState = {
              questions: res.questions,
              source: res.source,
              index: 0,
              currentQuestionIndex: 0,
              questionSeed: quizSeed,
              scores: {},
              answersByQ: {},
              finished: false,
            };
            broadcastRoomMove('QUIZ_MOVE', syncedQuiz, '', 'playing', {
              bypassTurnGuard: true,
            });
          }
        }
      } finally {
        setQuizLoadingAi(false);
      }
    },
    [aiDifficulty, broadcastRoomMove, quizSeed]
  );

  const resetQuiz = useCallback(
    (sync = false, seedOverride?: number) => {
      awardedMatchRef.current.quiz = false;
      const nextSeed =
        typeof seedOverride === 'number' && Number.isFinite(seedOverride)
          ? seedOverride
          : Math.floor(100000 + Math.random() * 899999);
      setQuizSeed(nextSeed);
      const freshQs = pickShuffledQuizQuestions(
        10,
        seedOverride ? [] : seenQuizPromptsRef.current,
        nextSeed
      );
      setQuizQuestions(freshQs);
      setQuizSource('curated-70-30');
      setQuizIndex(0);
      setQuizScore(0);
      setQuizAiScore(0);
      setQuizMultiplayerScores({});
      setQuizAnswersByQ({});
      setSelectedOption(null);
      setQuizFinished(false);
      setQuizTimer(15);
      if (sync && currentRoomRef.current) {
        const room = currentRoomRef.current;
        const resetState: QuizSyncedState = {
          questions: freshQs,
          source: 'curated-70-30',
          index: 0,
          currentQuestionIndex: 0,
          questionSeed: nextSeed,
          scores: {},
          answersByQ: {},
          finished: false,
        };
        multiplayerSocket.rematchGame(room.roomCode, resetState);
        rematchFirestoreGameRoom(room.roomCode, resetState, room.players[0]?.id || room.hostId).catch(() => {});
      } else if (!currentRoomRef.current && seedOverride === undefined) {
        void loadAiQuizQuestions(aiDifficulty);
      }
    },
    [aiDifficulty, loadAiQuizQuestions]
  );

  const resetChess = useCallback(
    (sync = true) => {
      clearAiTimers();
      awardedMatchRef.current.chess = false;
      const fresh = INITIAL_CHESS_BOARD.map((r) => [...r]);
      setChessBoard(fresh);
      setSelectedSquare(null);
      setChessTurn('white');
      setChessStatus('active');
      setChessWinner(null);
      setChessAiThinking(false);
      setChessLastMove(null);
      setChessCapturedPieces({ white: [], black: [] });
      setChessMoveLog(['Match reset. White to move first.']);
      if (sync && currentRoomRef.current) {
        const room = currentRoomRef.current;
        const resetState = {
          board: fresh,
          turn: 'white',
          log: ['Match reset. White to move first.'],
          status: 'active',
          winner: null,
          lastMove: null,
          capturedPieces: { white: [], black: [] },
        };
        multiplayerSocket.rematchGame(room.roomCode, resetState);
        rematchFirestoreGameRoom(room.roomCode, resetState, room.players[0]?.id || room.hostId).catch(() => {});
      }
    },
    [clearAiTimers]
  );

  const resetSnakeLadder = useCallback(
    (sync = true) => {
      clearAiTimers();
      clearRollTimers();
      awardedMatchRef.current.snake_ladder = false;
      slStateRef.current = { positions: { p1: 1, p2: 1 }, turn: 'p1', finished: false };
      setSlPositions({ p1: 1, p2: 1 });
      setSlTurn('p1');
      setSlDice(1);
      setSlRolling(false);
      setSlFinished(false);
      setSlMessage('Board reset! Your turn (Blue 📍) to roll.');
      if (sync && currentRoomRef.current) {
        const room = currentRoomRef.current;
        const resetState = {
          positions: { p1: 1, p2: 1 },
          turn: 'p1',
          dice: 1,
          message: 'Board reset! Player 1 (Blue 📍) to roll.',
          finished: false,
        };
        multiplayerSocket.rematchGame(room.roomCode, resetState);
        rematchFirestoreGameRoom(room.roomCode, resetState, room.players[0]?.id || room.hostId).catch(() => {});
      }
    },
    [clearAiTimers, clearRollTimers]
  );

  const resetCarromState = useCallback((sync = false) => {
    clearAiTimers();
    awardedMatchRef.current.carrom = false;
    const freshCarrom: CarromSyncedState = {
      coins: [],
      turn: 'player',
      scores: { player: 0, opponent: 0, queenHolder: '' },
      statusLog: ['Board reset! Tap board to aim or use sliders below.'],
      winnerMsg: null,
      finished: false,
      moveId: `carrom_reset_${Date.now()}`,
    };
    setCarromSyncedState(freshCarrom);
    if (sync && currentRoomRef.current) {
      const room = currentRoomRef.current;
      multiplayerSocket.rematchGame(room.roomCode, freshCarrom);
      rematchFirestoreGameRoom(room.roomCode, freshCarrom, room.players[0]?.id || room.hostId).catch(() => {});
    }
  }, [clearAiTimers]);

  const resetSpinState = useCallback(
    (sync = false) => {
      clearAiTimers();
      awardedMatchRef.current.spin_wheel = false;
      const freshSpin: SpinSyncedState = {
        rotation: 0,
        spinAngle: 0,
        isSpinning: false,
        spinResult: null,
        scores: {},
        spinsUsedByPlayer: {},
        round: 1,
        moveId: `spin_reset_${Date.now()}`,
      };
      setSpinSyncedState(freshSpin);
      if (sync && currentRoomRef.current) {
        const room = currentRoomRef.current;
        multiplayerSocket.rematchGame(room.roomCode, freshSpin);
        rematchFirestoreGameRoom(
          room.roomCode,
          freshSpin,
          room.players[0]?.id || room.hostId
        ).catch(() => {});
      }
    },
    [clearAiTimers]
  );

  const resetTruthDare = useCallback(() => {
    awardedMatchRef.current.truth_dare = false;
    setTruthDareState(null);
  }, []);

  const resetTankBattleState = useCallback((sync = false) => {
    awardedMatchRef.current.tank_battle = false;
    const nowMs = Date.now();
    const startId = `tank_${nowMs}_${Math.random().toString(36).slice(2, 6)}`;
    const freshTank: TankBattleSyncedState = {
      players: {},
      tanks: {},
      shots: {},
      bullets: {},
      bots: buildDefaultTankBotsMap(nowMs),
      botsInitialized: true,
      botShots: [],
      bricks: {},
      broken: {},
      destroyedBricks: {},
      powerUps: [],
      claimedPowerUps: {},
      botHits: {},
      flagUnlocked: false,
      winnerId: null,
      winnerName: null,
      finished: false,
      matchRewardClaimed: false,
      matchRewardClaimedBy: {},
      countdownStartedAt: nowMs,
      matchStartedAt: nowMs + 3000,
      roundStartId: startId,
      _startId: startId,
      moveSeq: 0,
      moveId: `tank_reset_${nowMs}`,
    };
    setTankSyncedState(sync ? freshTank : null);
    if (sync && currentRoomRef.current) {
      const room = currentRoomRef.current;
      multiplayerSocket.rematchGame(room.roomCode, freshTank);
      rematchFirestoreGameRoom(
        room.roomCode,
        freshTank,
        room.players[0]?.id || room.hostId,
        room.players
      ).catch(() => {});
    }
  }, []);

  const applySyncedMoveState = useCallback(
    (moveAction: string, gameState: any) => {
      if (!gameState || typeof gameState !== 'object') return;
      const seq = Number(gameState.moveSeq || 0);
      if (seq > 0) {
        recordMoveSeq(seq);
      }

      if (moveAction === 'REMATCH') {
        clearAiTimers();
        clearRollTimers();
        resetMoveTracking();
        awardedMatchRef.current.tictactoe = false;
        resetChess(false);
        resetLudo(false);
        if (Array.isArray(gameState.questions) && gameState.questions.length > 0) {
          awardedMatchRef.current.quiz = false;
          if (typeof gameState.questionSeed === 'number') setQuizSeed(gameState.questionSeed);
          setQuizQuestions(gameState.questions);
          setQuizSource(gameState.source || 'curated-70-30');
          setQuizIndex(0);
          setQuizScore(0);
          setQuizAiScore(0);
          setQuizMultiplayerScores({});
          setQuizAnswersByQ({});
          setSelectedOption(null);
          setQuizFinished(false);
          setQuizTimer(15);
        } else {
          resetQuiz(
            false,
            typeof gameState.questionSeed === 'number' ? gameState.questionSeed : undefined
          );
        }
        resetSnakeLadder(false);
        resetCarromState(false);
        resetSpinState();
        resetTruthDare();
        resetTankBattleState(false);
        return;
      }

      const isFromOpponent =
        typeof gameState.byPlayerId === 'string' &&
        gameState.byPlayerId.length > 0 &&
        !isSameUserId(gameState.byPlayerId, activePlayerIdRef.current);

      if (moveAction === 'TTT_MOVE') {
        // Handled directly via Firestore onSnapshot inside TicTacToeGame.tsx
        return;
      } else if (moveAction === 'LUDO_MOVE') {
        const nextTokens = Array.isArray(gameState.tokens)
          ? gameState.tokens
          : Array.isArray(gameState.pieces)
          ? gameState.pieces
          : ludoStateRef.current.tokens;
        const nextTurn = (typeof gameState.turn === 'number' ? gameState.turn : 0) as 0 | 1 | 2 | 3;
        const nextDice =
          typeof gameState.diceValue === 'number'
            ? gameState.diceValue
            : typeof gameState.dice === 'number'
            ? gameState.dice
            : ludoStateRef.current.dice;
        const nextWinner = gameState.winner !== undefined ? gameState.winner : null;
        const nextPhase: 'roll' | 'select' | 'finished' =
          nextWinner !== null && nextWinner !== undefined
            ? 'finished'
            : gameState.phase === 'select' || gameState.canMove === true
            ? 'select'
            : 'roll';
        const nextLegal =
          nextPhase === 'select' && Array.isArray(gameState.legalTokens) ? gameState.legalTokens : [];
        const nextSixes = typeof gameState.consecutiveSixes === 'number' ? gameState.consecutiveSixes : 0;
        const nextLog = Array.isArray(gameState.log) ? gameState.log : ludoStateRef.current.log;

        ludoStateRef.current = {
          tokens: nextTokens,
          turn: nextTurn,
          dice: nextDice,
          phase: nextPhase,
          legalTokens: nextLegal,
          consecutiveSixes: nextSixes,
          winner: nextWinner,
          log: nextLog,
        };
        setLudoTokens(nextTokens);
        setLudoTurn(nextTurn);
        setLudoDice(nextDice);
        setLudoLog(nextLog);
        setLudoConsecutiveSixes(nextSixes);
        setLudoLegalTokens(nextLegal);
        setLudoRolling(false);
        setLudoPhase(nextPhase);
        setLudoWinner(nextWinner);

        if (nextWinner !== null && nextWinner !== undefined && isFromOpponent) {
          soundFx.playMove();
          triggerGameAward('ludo', {
            gameId: 'ludo',
            gameName: 'Ludo',
            mode: gameModeRef.current,
            outcome: 'loss',
            pointsEarned: 10,
            scoreSummary: `${LUDO_COLORS[nextWinner]?.name || 'Opponent'} won Ludo`,
          });
        }
      } else if (moveAction === 'CHESS_MOVE') {
        setSelectedSquare(null);
        if (Array.isArray(gameState.board)) setChessBoard(gameState.board);
        else if (Array.isArray(gameState.pieces)) setChessBoard(gameState.pieces);
        if (gameState.turn) setChessTurn(gameState.turn);
        if (Array.isArray(gameState.log)) setChessMoveLog(gameState.log);
        if (gameState.status) setChessStatus(gameState.status);
        if (gameState.winner !== undefined) setChessWinner(gameState.winner);
        if (gameState.lastMove !== undefined) setChessLastMove(gameState.lastMove);
        if (gameState.capturedPieces && typeof gameState.capturedPieces === 'object') {
          setChessCapturedPieces({
            white: Array.isArray(gameState.capturedPieces.white) ? gameState.capturedPieces.white : [],
            black: Array.isArray(gameState.capturedPieces.black) ? gameState.capturedPieces.black : [],
          });
        }
        if (gameState.winner && isFromOpponent) {
          const isDraw = gameState.winner === 'draw';
          triggerGameAward('chess', {
            gameId: 'chess',
            gameName: 'Chess',
            mode: gameModeRef.current,
            outcome: isDraw ? 'draw' : 'loss',
            pointsEarned: isDraw ? 20 : 10,
            scoreSummary: isDraw ? 'Stalemate Draw' : `Checkmate by ${gameState.winner}`,
          });
        }
      } else if (moveAction === 'SL_MOVE') {
        const nextPos =
          gameState.playerPositions ||
          gameState.positions ||
          (gameState.pieces && typeof gameState.pieces === 'object' && !Array.isArray(gameState.pieces)
            ? gameState.pieces
            : null) ||
          slStateRef.current.positions;
        const nextSlTurn = (gameState.turn || 'p1') as 'p1' | 'p2';
        const nextFinished = Boolean(gameState.finished);
        const nextDiceVal =
          typeof gameState.diceValue === 'number' ? gameState.diceValue : gameState.dice;
        slStateRef.current = { positions: nextPos, turn: nextSlTurn, finished: nextFinished };
        setSlPositions(nextPos);
        setSlTurn(nextSlTurn);
        if (typeof nextDiceVal === 'number') setSlDice(nextDiceVal);
        if (gameState.message) setSlMessage(gameState.message);
        setSlRolling(false);
        setSlFinished(nextFinished);
        if (nextFinished && isFromOpponent) {
          triggerGameAward('snake_ladder', {
            gameId: 'snake_ladder',
            gameName: 'Snake & Ladder',
            mode: gameModeRef.current,
            outcome: 'loss',
            pointsEarned: 10,
            scoreSummary: 'Opponent finished Square 100 first',
          });
        }
      } else if (moveAction === 'CARROM_MOVE') {
        setCarromSyncedState(gameState as CarromSyncedState);
      } else if (moveAction === 'SPIN_MOVE') {
        setSpinSyncedState(gameState as SpinSyncedState);
      } else if (moveAction === 'QUIZ_MOVE') {
        const synced = gameState as QuizSyncedState;
        if (typeof synced.questionSeed === 'number') {
          setQuizSeed(synced.questionSeed);
        }
        if (Array.isArray(synced.questions) && synced.questions.length > 0) {
          setQuizQuestions(synced.questions);
        } else if (typeof synced.questionSeed === 'number') {
          setQuizQuestions(pickShuffledQuizQuestions(10, [], synced.questionSeed));
        }
        if (synced.source) setQuizSource(synced.source);
        if (synced.scores && typeof synced.scores === 'object') {
          setQuizMultiplayerScores(synced.scores);
          const myScoreEntry = Object.entries(synced.scores).find(([pid]) =>
            isSameUserId(pid, activePlayerIdRef.current)
          );
          if (myScoreEntry && typeof myScoreEntry[1] === 'number') {
            setQuizScore(myScoreEntry[1]);
          }
        }
        if (synced.answersByQ && typeof synced.answersByQ === 'object') {
          setQuizAnswersByQ(synced.answersByQ);
        }
        const incomingIndex =
          typeof synced.currentQuestionIndex === 'number'
            ? synced.currentQuestionIndex
            : synced.index;
        if (typeof incomingIndex === 'number') {
          setQuizIndex((prevIdx) => {
            if (incomingIndex !== prevIdx) {
              setSelectedOption(null);
              setQuizTimer(15);
            }
            return incomingIndex;
          });
        }
        if (typeof synced.finished === 'boolean') {
          setQuizFinished(synced.finished);
          if (synced.finished) {
            const myScoreEntry = Object.entries(synced.scores || {}).find(([pid]) =>
              isSameUserId(pid, activePlayerIdRef.current)
            );
            const myFinal = Number(myScoreEntry?.[1] ?? 0);
            const otherScores = Object.entries(synced.scores || {})
              .filter(([pid]) => !isSameUserId(pid, activePlayerIdRef.current))
              .map(([, val]) => Number(val || 0));
            const topOther = otherScores.length > 0 ? Math.max(...otherScores) : 0;
            const wonMatch = otherScores.length > 0 ? myFinal >= topOther : myFinal >= 300;
            const pts = wonMatch ? 55 : myFinal > 0 ? 25 : 10;
            triggerGameAward('quiz', {
              gameId: 'quiz',
              gameName: 'Quiz Battle',
              mode: gameModeRef.current,
              outcome: wonMatch ? 'win' : 'loss',
              pointsEarned: pts,
              scoreSummary:
                otherScores.length > 0
                  ? `Scored ${myFinal} vs Opponent ${topOther}`
                  : `Scored ${myFinal} pts`,
            });
          }
        }
      } else if (moveAction === 'TD_MOVE') {
        setTruthDareState(gameState as TruthAndDareState);
      } else if (moveAction === 'TANK_MOVE') {
        const incoming = gameState as TankBattleSyncedState;
        setTankSyncedState((prev) => {
          const isNewRound = Boolean(
            (incoming.roundStartId && incoming.roundStartId !== prev?.roundStartId) ||
              (incoming._startId && incoming._startId !== prev?._startId)
          );
          if (isNewRound) {
            return {
              ...incoming,
              players: incoming.players || {},
              tanks: incoming.tanks || {},
              shots: incoming.shots || {},
              bullets: incoming.bullets || {},
              bricks: incoming.bricks || {},
              broken: incoming.broken || {},
              destroyedBricks: incoming.destroyedBricks || {},
              claimedPowerUps: incoming.claimedPowerUps || {},
              botHits: incoming.botHits || {},
            };
          }
          const mergeTankMapByTs = (
            prevMap?: Record<string, any>,
            incMap?: Record<string, any>
          ) => {
            const out: Record<string, any> = { ...(prevMap || {}) };
            if (incMap && typeof incMap === 'object') {
              Object.entries(incMap).forEach(([k, val]) => {
                if (!val || typeof val !== 'object') return;
                const prevEntry = out[k];
                const prevTs = Number(
                  prevEntry?.ts ?? prevEntry?.updatedAtMs ?? prevEntry?.updatedAt ?? 0
                );
                const incTs = Number(
                  val?.ts ?? val?.updatedAtMs ?? val?.updatedAt ?? 0
                );
                if (prevEntry && prevTs > 0 && (incTs <= 0 || incTs < prevTs)) {
                  return;
                }
                out[k] = val;
              });
            }
            return out;
          };
          const incomingBotsCount = Array.isArray(incoming.bots)
            ? incoming.bots.length
            : incoming.bots && typeof incoming.bots === 'object'
            ? Object.keys(incoming.bots).length
            : 0;
          return {
            ...(prev || {}),
            ...incoming,
            players: mergeTankMapByTs(prev?.players, incoming.players),
            tanks: mergeTankMapByTs(prev?.tanks, incoming.tanks),
            shots: {
              ...(prev?.shots || {}),
              ...(incoming.shots || {}),
            },
            bullets: {
              ...(prev?.bullets || {}),
              ...(incoming.bullets || {}),
            },
            bricks: {
              ...(prev?.bricks || {}),
              ...(incoming.bricks || {}),
            },
            broken: {
              ...(prev?.broken || {}),
              ...(incoming.broken || {}),
            },
            destroyedBricks: {
              ...(prev?.destroyedBricks || {}),
              ...(incoming.destroyedBricks || {}),
            },
            claimedPowerUps: {
              ...(prev?.claimedPowerUps || {}),
              ...(incoming.claimedPowerUps || {}),
            },
            botHits: {
              ...(prev?.botHits || {}),
              ...(incoming.botHits || {}),
            },
            bots: incomingBotsCount > 0 ? incoming.bots : prev?.bots,
            botsInitialized: Boolean(incoming.botsInitialized || prev?.botsInitialized),
            botShots: incoming.botShots !== undefined ? incoming.botShots : prev?.botShots,
            powerUps: incoming.powerUps !== undefined ? incoming.powerUps : prev?.powerUps,
          };
        });
      }
    },
    [
      clearAiTimers,
      clearRollTimers,
      recordMoveSeq,
      resetCarromState,
      resetChess,
      resetLudo,
      resetMoveTracking,
      resetQuiz,
      resetSnakeLadder,
      resetSpinState,
      resetTankBattleState,
      resetTruthDare,
      triggerGameAward,
    ]
  );

  const attachFirestoreRoomSubscription = useCallback(
    (roomCode: string) => {
      clearAiTimers();
      seenReactionIdsRef.current.clear();
      lastStartIdRef.current = null;
      prevRoomStatusRef.current = null;
      prevRoomStartedRef.current = false;

      attachRoomSubscription(
        roomCode,
        (room, moveAction) => {
          const stillMember =
            room.players.some((p) => isSameUserId(p.id, activePlayer.id)) ||
            (room.waitingPlayers || []).some((p) => isSameUserId(p.id, activePlayer.id)) ||
            isSameUserId(room.player1Id, activePlayer.id) ||
            isSameUserId(room.player1, activePlayer.id) ||
            isSameUserId(room.hostId, activePlayer.id) ||
            isSameUserId(room.player2, activePlayer.id) ||
            isSameUserId(room.player2Id, activePlayer.id) ||
            isSameUserId(room.guestId, activePlayer.id) ||
            Boolean(
              (firebaseAuthUid || fbAuthUid) &&
                (room.player1AuthUid === (firebaseAuthUid || fbAuthUid) ||
                  room.player2AuthUid === (firebaseAuthUid || fbAuthUid))
            );

          if (!stillMember) {
            detachRoomSubscription();
            setCurrentRoom(null);
            setWaiting(false);
            setGameStarted(false);
            setIsLobbyOpen(false);
            setIsMatchmakingOpen(false);
            setJoinError('You were removed from the room.');
            return;
          }

          currentRoomRef.current = room;
          setCurrentRoom(room);
          setJoinError(null);

          if (room.isOpenGroup) {
            setGameMode('open_group');
          }

          // Automatically switch selectedGame to match room gameId
          if (room.gameId) {
            setSelectedGame(room.gameId as GameId);
          }

          const wasStatus = prevRoomStatusRef.current;
          const wasStartedBefore = prevRoomStartedRef.current;
          prevRoomStatusRef.current = room.status;

          const hasPlayer2 = Boolean(
            (room.guestId && room.guestId.trim().length > 0) ||
              (room.player2Id && room.player2Id.trim().length > 0) ||
              (room.player2 && room.player2.trim().length > 0)
          );
          const isRoomActive =
            room.status === 'active' ||
            room.status === 'playing' ||
            hasPlayer2 ||
            isRoomMatchStarted(room);
          prevRoomStartedRef.current = isRoomActive;

          if (isRoomActive) {
            setWaiting(false);
            setGameStarted(true);
            setIsMatchmakingOpen(false);
            setIsModeSelectOpen(false);
            if (!wasStartedBefore) {
              clearAiTimers();
              setIsLobbyOpen(false);
            }
          } else {
            setWaiting(true);
            setGameStarted(false);
          }

          // Ensure all players start on a clean board on GAME_START or waiting->active/in_game transition
          const roomTankPayload = room.tankBattle || room.tankMatch;
          const incomingStartId =
            typeof roomTankPayload?.roundStartId === 'string' && roomTankPayload.roundStartId
              ? roomTankPayload.roundStartId
              : typeof room.gameState?._startId === 'string'
              ? room.gameState._startId
              : null;
          const isFreshGameStart =
            ((moveAction === 'GAME_START' || moveAction === 'REMATCH') &&
              incomingStartId &&
              incomingStartId !== lastStartIdRef.current) ||
            ((wasStatus === 'waiting' || !wasStartedBefore) &&
              isRoomActive &&
              (!room.gameState || !room.gameState.moveId) &&
              !roomTankPayload?.botsInitialized);

          if (!wasStartedBefore && isRoomActive && room.isPublicMatch && !room.isOpenGroup) {
            if (lastMatchToastRoomRef.current !== room.roomCode) {
              lastMatchToastRoomRef.current = room.roomCode;
              const displayCode =
                room.roomCode.length > 8 ? room.roomCode.slice(0, 6).toUpperCase() : room.roomCode;
              soundFx.playWin();
              showRewardToast(`Match found! Connected to Room #${displayCode}`);
            }
          }

          if (isFreshGameStart) {
            if (incomingStartId) lastStartIdRef.current = incomingStartId;
            const syncedInitState = room.boardState || room.gameState;
            const incomingQuizSeed =
              typeof syncedInitState?.questionSeed === 'number'
                ? syncedInitState.questionSeed
                : undefined;
            clearAiTimers();
            clearRollTimers();
            resetMoveTracking();
            awardedMatchRef.current.tictactoe = false;
            resetChess(false);
            resetLudo(false);
            resetQuiz(false, incomingQuizSeed);
            resetSnakeLadder(false);
            resetCarromState(false);
            resetSpinState();
            resetTruthDare();
            resetTankBattleState(false);
          }

          if (Array.isArray(room.messages) && room.messages.length > 0) {
            setChatMessages((prev) => {
              if (room.messages.length > prev.length && !isChatOpenRef.current) {
                setUnreadChatCount((c) => c + (room.messages.length - prev.length));
              }
              return room.messages;
            });
          }

          if (Array.isArray(room.reactions)) {
            room.reactions.forEach((rx) => {
              if (Date.now() - rx.createdAtMs < 12000) {
                spawnFloatingReaction(rx.id, rx.emoji, rx.senderName);
              } else {
                seenReactionIdsRef.current.add(rx.id);
              }
            });
          }

          const syncedBoardState =
            room.gameId === 'tank_battle'
              ? roomTankPayload || room.boardState || room.gameState
              : room.boardState || room.gameState;
          const inferredAction =
            room.gameId === 'ludo'
              ? 'LUDO_MOVE'
              : room.gameId === 'chess'
              ? 'CHESS_MOVE'
              : room.gameId === 'snake_ladder'
              ? 'SL_MOVE'
              : room.gameId === 'carrom'
              ? 'CARROM_MOVE'
              : room.gameId === 'quiz'
              ? 'QUIZ_MOVE'
              : room.gameId === 'spin_wheel'
              ? 'SPIN_MOVE'
              : room.gameId === 'truth_dare'
              ? 'TD_MOVE'
              : room.gameId === 'tank_battle'
              ? 'TANK_MOVE'
              : 'TTT_MOVE';
          const hasSyncedMovePayload = Boolean(
            syncedBoardState &&
              typeof syncedBoardState === 'object' &&
              (syncedBoardState.moveId ||
                (room.gameId === 'carrom' &&
                  Array.isArray(syncedBoardState.coins) &&
                  syncedBoardState.coins.length > 0) ||
                (room.gameId === 'tank_battle' &&
                  ((syncedBoardState.players && Object.keys(syncedBoardState.players).length > 0) ||
                    (syncedBoardState.tanks && Object.keys(syncedBoardState.tanks).length > 0) ||
                    (Array.isArray(syncedBoardState.bots)
                      ? syncedBoardState.bots.length > 0
                      : syncedBoardState.bots && Object.keys(syncedBoardState.bots).length > 0))) ||
                (room.gameId !== 'carrom' &&
                  room.gameId !== 'tank_battle' &&
                  Object.keys(syncedBoardState).some((k) => !k.startsWith('_'))))
          );
          const effectiveMoveAction =
            moveAction && moveAction !== 'ROOM_CREATED' && moveAction !== 'GAME_START'
              ? moveAction
              : hasSyncedMovePayload
              ? inferredAction
              : '';
          if (syncedBoardState && effectiveMoveAction) {
            applySyncedMoveState(effectiveMoveAction, syncedBoardState);
          }
        },
        () => {
          setCurrentRoom(null);
          setWaiting(false);
          setGameStarted(false);
          setIsLobbyOpen(false);
          setIsMatchmakingOpen(false);
          setGameMode('ai');
        }
      );
    },
    [
      activePlayer.id,
      applySyncedMoveState,
      attachRoomSubscription,
      clearAiTimers,
      detachRoomSubscription,
      isRoomMatchStarted,
      resetCarromState,
      resetChess,
      resetLudo,
      resetMoveTracking,
      resetQuiz,
      resetSnakeLadder,
      resetSpinState,
      resetTankBattleState,
      resetTruthDare,
      showRewardToast,
      spawnFloatingReaction,
    ]
  );

  useEffect(() => {
    return () => {
      void releasePublicQueueSlotIfOwner(
        selectedGameRef.current,
        activePlayerIdRef.current,
        currentRoomRef.current?.roomCode
      );
      void leaveMatchmakingQueue(activePlayerIdRef.current);
      detachRoomSubscription();
    };
  }, [detachRoomSubscription]);

  // --------------------------------------------------------------------------
  // WebSocket Lifecycle & Event Handlers (fast-path alongside Firestore)
  // --------------------------------------------------------------------------
  useEffect(() => {
    multiplayerSocket.connect();

    const handleConnectionStatus = (data: { connected: boolean }) => {
      setSocketConnected(data.connected);
    };

    const handleRoomCreated = (data: { room: MultiplayerRoom }) => {
      if (!currentRoomRef.current) {
        setCurrentRoom(data.room);
      }
      const started = isRoomMatchStarted(data.room);
      setWaiting(!started);
      setGameStarted(started);
      setJoinError(null);
      setIsModeSelectOpen(false);
      setIsLobbyOpen(!started);
    };

    const handleRoomUpdated = (data: { room: MultiplayerRoom }) => {
      setCurrentRoom(data.room);
      setJoinError(null);
      if (isRoomMatchStarted(data.room)) {
        setWaiting(false);
        setGameStarted(true);
        setIsLobbyOpen(false);
        setIsMatchmakingOpen(false);
        setIsModeSelectOpen(false);
      }
    };

    const handleGameStarted = (data: { room: MultiplayerRoom }) => {
      setCurrentRoom(data.room);
      setWaiting(false);
      setGameStarted(true);
      setIsLobbyOpen(false);
      setIsMatchmakingOpen(false);
      setIsModeSelectOpen(false);
    };

    const handleGameStateUpdated = (data: {
      roomCode: string;
      moveAction: string;
      gameState: any;
    }) => {
      if (!currentRoomRef.current || currentRoomRef.current.roomCode !== data.roomCode) return;
      applySyncedMoveState(data.moveAction, data.gameState);
    };

    const handleGameReset = (data: { room: MultiplayerRoom }) => {
      clearAiTimers();
      setCurrentRoom(data.room);
      awardedMatchRef.current.tictactoe = false;
      resetChess(false);
      resetLudo(false);
      resetQuiz(false);
      resetSnakeLadder(false);
      resetCarromState(false);
      resetSpinState();
      resetTruthDare();
      resetTankBattleState(false);
    };

    const handleChatMessage = (data: { message: InGameChatMessage }) => {
      setChatMessages((prev) => {
        if (prev.some((m) => m.id === data.message.id)) return prev;
        return [...prev, data.message];
      });
      if (!isChatOpenRef.current) {
        setUnreadChatCount((c) => c + 1);
      }
    };

    const handleReactionReceived = (data: {
      roomCode: string;
      reaction: { id: string; emoji: string; senderName: string };
    }) => {
      if (!currentRoomRef.current || currentRoomRef.current.roomCode !== data.roomCode) return;
      if (data.reaction) {
        spawnFloatingReaction(data.reaction.id, data.reaction.emoji, data.reaction.senderName);
      }
    };

    const handleModerationUpdated = (data: {
      roomCode: string;
      mutedVoiceIds: string[];
      mutedChatIds: string[];
    }) => {
      setCurrentRoom((prev) =>
        prev && prev.roomCode === data.roomCode
          ? { ...prev, mutedVoiceIds: data.mutedVoiceIds, mutedChatIds: data.mutedChatIds }
          : prev
      );
    };

    const handleCallSignal = (data: any) => {
      if (data.signalData?.type === 'CALL_START') {
        setActiveCallType(data.callType || 'video');
      } else if (data.signalData?.type === 'CALL_END') {
        setActiveCallType(null);
      }
    };

    const handlePlayerKicked = (data: { targetPlayerId: string; room: MultiplayerRoom }) => {
      if (isSameUserId(data.targetPlayerId, activePlayer.id)) {
        setCurrentRoom(null);
        setWaiting(false);
        setGameStarted(false);
        setIsLobbyOpen(false);
        setIsMatchmakingOpen(false);
        setJoinError('You were removed from the room by the host.');
      } else {
        setCurrentRoom(data.room);
      }
    };

    const handleError = (data: { code: string; message: string }) => {
      if (data.code === 'CHAT_MUTED') {
        showRewardToast(data.message || 'Your chat access was restricted by the Room Host.');
        return;
      }
      if (!currentRoomRef.current) {
        setJoinError(data.message || 'Room error occurred.');
      }
    };

    multiplayerSocket.on('CONNECTION_STATUS', handleConnectionStatus);
    multiplayerSocket.on('ROOM_CREATED', handleRoomCreated);
    multiplayerSocket.on('ROOM_UPDATED', handleRoomUpdated);
    multiplayerSocket.on('GAME_STARTED', handleGameStarted);
    multiplayerSocket.on('GAME_STATE_UPDATED', handleGameStateUpdated);
    multiplayerSocket.on('GAME_RESET', handleGameReset);
    multiplayerSocket.on('CHAT_MESSAGE_RECEIVED', handleChatMessage);
    multiplayerSocket.on('REACTION_RECEIVED', handleReactionReceived);
    multiplayerSocket.on('MODERATION_UPDATED', handleModerationUpdated);
    multiplayerSocket.on('CALL_SIGNAL_RECEIVED', handleCallSignal);
    multiplayerSocket.on('PLAYER_KICKED', handlePlayerKicked);
    multiplayerSocket.on('ERROR', handleError);

    return () => {
      multiplayerSocket.off('CONNECTION_STATUS', handleConnectionStatus);
      multiplayerSocket.off('ROOM_CREATED', handleRoomCreated);
      multiplayerSocket.off('ROOM_UPDATED', handleRoomUpdated);
      multiplayerSocket.off('GAME_STARTED', handleGameStarted);
      multiplayerSocket.off('GAME_STATE_UPDATED', handleGameStateUpdated);
      multiplayerSocket.off('GAME_RESET', handleGameReset);
      multiplayerSocket.off('CHAT_MESSAGE_RECEIVED', handleChatMessage);
      multiplayerSocket.off('REACTION_RECEIVED', handleReactionReceived);
      multiplayerSocket.off('MODERATION_UPDATED', handleModerationUpdated);
      multiplayerSocket.off('CALL_SIGNAL_RECEIVED', handleCallSignal);
      multiplayerSocket.off('PLAYER_KICKED', handlePlayerKicked);
      multiplayerSocket.off('ERROR', handleError);
    };
  }, [
    activePlayer.id,
    applySyncedMoveState,
    clearAiTimers,
    isRoomMatchStarted,
    resetChess,
    resetLudo,
    resetQuiz,
    resetSnakeLadder,
    resetCarromState,
    resetSpinState,
    resetTruthDare,
    showRewardToast,
    spawnFloatingReaction,
  ]);

  // Reactive Guard: guarantee waiting=false & gameStarted=true the millisecond status==='active' or player2Id syncs
  useEffect(() => {
    if (!currentRoom) return;
    if (
      currentRoom.status === 'active' ||
      currentRoom.status === 'playing' ||
      currentRoom.status === 'in_game' ||
      Boolean(currentRoom.guestId && currentRoom.guestId.trim().length > 0) ||
      Boolean(currentRoom.player2Id && currentRoom.player2Id.trim().length > 0) ||
      isRoomMatchStarted(currentRoom)
    ) {
      setWaiting(false);
      setGameStarted(true);
      setIsMatchmakingOpen(false);
      setIsLobbyOpen(false);
      setIsModeSelectOpen(false);
    }
  }, [
    currentRoom?.roomCode,
    currentRoom?.status,
    currentRoom?.player1,
    currentRoom?.player1Id,
    currentRoom?.player2,
    currentRoom?.player2Id,
    currentRoom?.players.length,
    isRoomMatchStarted,
  ]);

  // Single-source-of-truth turn reconciliation: keep Ludo, Chess, and Snake & Ladder local turns,
  // diceValue, and pieces aligned with `currentRoom` on every Firestore snapshot.
  useEffect(() => {
    if (
      gameMode === 'ai' ||
      !currentRoom ||
      currentRoom.status === 'finished' ||
      !isRoomMatchStarted(currentRoom)
    ) {
      return;
    }
    const seats = currentRoom.seats && currentRoom.seats.length > 0 ? currentRoom.seats : [];
    const idxFromRoom =
      typeof currentRoom.currentTurnIndex === 'number'
        ? currentRoom.currentTurnIndex
        : typeof currentRoom.turnIndex === 'number'
        ? currentRoom.turnIndex
        : 0;
    const roomTurnId =
      currentRoom.turnUid ||
      currentRoom.currentTurn ||
      currentRoom.currentTurnUserId ||
      seats[idxFromRoom]?.uid ||
      currentRoom.hostId ||
      currentRoom.players[0]?.id ||
      '';
    if (!roomTurnId) return;

    const p2Id = currentRoom.guestId || currentRoom.players[1]?.id || currentRoom.player2Id || '';
    const syncedBoard = currentRoom.boardState || currentRoom.gameState;
    const roomDiceVal =
      typeof currentRoom.diceValue === 'number'
        ? currentRoom.diceValue
        : typeof currentRoom.diceRoll === 'number'
        ? currentRoom.diceRoll
        : typeof syncedBoard?.diceValue === 'number'
        ? syncedBoard.diceValue
        : typeof syncedBoard?.dice === 'number'
        ? syncedBoard.dice
        : undefined;
    const isRemoteActor = Boolean(
      currentRoom.lastMove?.byPlayerId &&
        !isSameUserId(currentRoom.lastMove.byPlayerId, activePlayer.id)
    );

    if (selectedGame === 'snake_ladder' && !slFinished) {
      const expectedSlTurn: 'p1' | 'p2' = p2Id && isSameUserId(roomTurnId, p2Id) ? 'p2' : 'p1';
      const roomSlPieces =
        syncedBoard?.playerPositions ||
        syncedBoard?.positions ||
        (currentRoom.pieces &&
        typeof currentRoom.pieces === 'object' &&
        !Array.isArray(currentRoom.pieces)
          ? (currentRoom.pieces as { p1?: number; p2?: number })
          : null);
      if (isRemoteActor && roomSlPieces && typeof roomSlPieces.p1 === 'number' && typeof roomSlPieces.p2 === 'number') {
        const nextSlPos = { p1: roomSlPieces.p1, p2: roomSlPieces.p2 };
        if (
          nextSlPos.p1 !== slStateRef.current.positions.p1 ||
          nextSlPos.p2 !== slStateRef.current.positions.p2
        ) {
          slStateRef.current = { ...slStateRef.current, positions: nextSlPos };
          setSlPositions(nextSlPos);
        }
      }
      if (isRemoteActor && typeof roomDiceVal === 'number' && roomDiceVal !== slDice) {
        setSlDice(roomDiceVal);
      }
      if (slStateRef.current.turn !== expectedSlTurn) {
        slStateRef.current = { ...slStateRef.current, turn: expectedSlTurn };
        setSlTurn(expectedSlTurn);
        setSlRolling(false);
      }
    } else if (selectedGame === 'chess' && !chessWinner) {
      const expectedChessTurn: 'white' | 'black' =
        p2Id && isSameUserId(roomTurnId, p2Id) ? 'black' : 'white';
      const roomChessBoard = Array.isArray(syncedBoard?.board)
        ? syncedBoard.board
        : Array.isArray(currentRoom.pieces)
        ? currentRoom.pieces
        : null;
      if (isRemoteActor && Array.isArray(roomChessBoard)) {
        setChessBoard(roomChessBoard);
      }
      if (chessTurn !== expectedChessTurn) {
        setSelectedSquare(null);
        setChessTurn(expectedChessTurn);
      }
    } else if (selectedGame === 'ludo' && ludoPhase !== 'finished' && ludoWinner === null) {
      let expectedLudoSeat: 0 | 1 | 2 | 3 = 0;
      if (currentRoom.players.length <= 2) {
        expectedLudoSeat = p2Id && isSameUserId(roomTurnId, p2Id) ? 2 : 0;
      } else {
        const playerIdx = currentRoom.players.findIndex((p) => isSameUserId(p.id, roomTurnId));
        const seatIdx =
          playerIdx >= 0 ? playerIdx : resolveTurnIndexFromUid(seats, roomTurnId);
        expectedLudoSeat = ((Math.max(0, seatIdx) % 4) as 0 | 1 | 2 | 3);
      }
      const roomLudoTokens = Array.isArray(syncedBoard?.tokens)
        ? syncedBoard.tokens
        : Array.isArray(currentRoom.pieces)
        ? currentRoom.pieces
        : null;
      if (isRemoteActor && Array.isArray(roomLudoTokens)) {
        ludoStateRef.current = { ...ludoStateRef.current, tokens: roomLudoTokens };
        setLudoTokens(roomLudoTokens);
      }
      if (isRemoteActor && typeof roomDiceVal === 'number' && roomDiceVal !== ludoStateRef.current.dice) {
        ludoStateRef.current = { ...ludoStateRef.current, dice: roomDiceVal };
        setLudoDice(roomDiceVal);
      }
      if (ludoStateRef.current.turn !== expectedLudoSeat) {
        ludoStateRef.current = {
          ...ludoStateRef.current,
          turn: expectedLudoSeat,
          phase: 'roll',
          legalTokens: [],
        };
        setLudoTurn(expectedLudoSeat);
        setLudoPhase('roll');
        setLudoLegalTokens([]);
        setLudoRolling(false);
      }
    }
  }, [
    activePlayer.id,
    chessTurn,
    chessWinner,
    currentRoom,
    gameMode,
    isRoomMatchStarted,
    ludoPhase,
    ludoWinner,
    selectedGame,
    slDice,
    slFinished,
  ]);

  // Real-Time Single Shared Room Matchmaking Sync:
  // Keeps Player 1 subscribed to their single shared waiting room, polls the shared doc directly as a backup trigger,
  // and deterministically converges if any older waiting room exists.
  useEffect(() => {
    if (
      !isMatchmakingOpen ||
      gameMode !== 'random' ||
      !currentRoomRef.current ||
      gameStarted ||
      isRoomMatchStarted(currentRoomRef.current)
    ) {
      return;
    }

    let cancelled = false;
    let settled = false;
    const myCode = currentRoomRef.current.roomCode;

    const enterMatchedRoom = (room: MultiplayerRoom, isNewSubscription = true) => {
      if (cancelled || settled) return;
      settled = true;
      clearAiTimers();
      awardedMatchRef.current.tictactoe = false;
      const roomTankSnap = room.tankBattle || room.tankMatch;
      const syncedBoard =
        room.gameId === 'tank_battle'
          ? roomTankSnap || room.boardState || room.gameState
          : room.boardState || room.gameState;
      const hasExistingMoves = Boolean(
        (room.gameId === 'tank_battle' &&
          (roomTankSnap?.botsInitialized ||
            (roomTankSnap?.players && Object.keys(roomTankSnap.players).length > 0))) ||
          (syncedBoard &&
            (syncedBoard.moveId ||
              (Array.isArray(syncedBoard.board) && syncedBoard.board.some((c: any) => c !== null))))
      );
      if (!hasExistingMoves) {
        resetChess(false);
        resetLudo(false);
        resetQuiz(false);
        resetSnakeLadder(false);
        resetCarromState(false);
        resetSpinState();
        resetTruthDare();
        resetTankBattleState(false);
      } else {
        const lastAction =
          room.gameId === 'ludo'
            ? 'LUDO_MOVE'
            : room.gameId === 'chess'
            ? 'CHESS_MOVE'
            : room.gameId === 'snake_ladder'
            ? 'SL_MOVE'
            : room.gameId === 'carrom'
            ? 'CARROM_MOVE'
            : room.gameId === 'quiz'
            ? 'QUIZ_MOVE'
            : room.gameId === 'spin_wheel'
            ? 'SPIN_MOVE'
            : room.gameId === 'truth_dare'
            ? 'TD_MOVE'
            : room.gameId === 'tank_battle'
            ? 'TANK_MOVE'
            : 'TTT_MOVE';
        applySyncedMoveState(lastAction, syncedBoard);
      }
      setSubView('play');
      currentRoomRef.current = room;
      setCurrentRoom(room);
      setWaiting(false);
      setGameStarted(true);
      setIsModeSelectOpen(false);
      setIsLobbyOpen(false);
      setIsMatchmakingOpen(false);
      if (isNewSubscription) {
        attachFirestoreRoomSubscription(room.roomCode);
      }
      const displayCode =
        room.roomCode.length > 8 ? room.roomCode.slice(0, 6).toUpperCase() : room.roomCode;
      soundFx.playWin();
      showRewardToast(`Match found! Connected to Room #${displayCode}`);
    };

    const checkOwnRoom = async () => {
      if (cancelled || settled) return;
      try {
        // Direct server read guarantees instant transition even if onSnapshot stream lags
        const freshOwnRoom = await fetchFirestoreGameRoomByCode(myCode);
        if (!cancelled && !settled && freshOwnRoom && isRoomMatchStarted(freshOwnRoom)) {
          enterMatchedRoom(freshOwnRoom, false);
        }
      } catch {
        // Retry on next poll tick
      }
    };

    const initialPollTimer = window.setTimeout(() => {
      void checkOwnRoom();
    }, 350);

    const pollTimer = window.setInterval(() => {
      void checkOwnRoom();
    }, 1500);

    const handleBeforeUnload = () => {
      void releasePublicQueueSlotIfOwner(selectedGame, activePlayerRef.current.id, myCode);
      void kickOrLeaveFirestoreRoom(myCode, activePlayerRef.current.id);
    };
    window.addEventListener('beforeunload', handleBeforeUnload);

    return () => {
      cancelled = true;
      window.removeEventListener('beforeunload', handleBeforeUnload);
      window.clearTimeout(initialPollTimer);
      window.clearInterval(pollTimer);
    };
  }, [
    isMatchmakingOpen,
    gameMode,
    gameStarted,
    currentRoom?.roomCode,
    selectedGame,
    activePlayer.id,
    applySyncedMoveState,
    isRoomMatchStarted,
    attachFirestoreRoomSubscription,
    detachRoomSubscription,
    clearAiTimers,
    resetChess,
    resetLudo,
    resetQuiz,
    resetSnakeLadder,
    resetCarromState,
    resetSpinState,
    resetTankBattleState,
    resetTruthDare,
    showRewardToast,
  ]);

  // --------------------------------------------------------------------------
  // Multiplayer Room Actions (Firestore Authoritative + WS Fast-Path)
  // --------------------------------------------------------------------------
  const cleanupActiveRoomBeforeSwitch = async () => {
    const existing = currentRoomRef.current;
    await releasePublicQueueSlotIfOwner(
      selectedGameRef.current,
      activePlayer.id,
      existing?.roomCode
    ).catch(() => {});
    await leaveMatchmakingQueue(activePlayer.id).catch(() => {});
    if (existing) {
      detachRoomSubscription();
      multiplayerSocket.leaveRoom(existing.roomCode, activePlayer.id);
      await kickOrLeaveFirestoreRoom(existing.roomCode, activePlayer.id).catch(() => {});
      setCurrentRoom(null);
    } else {
      await releasePreviousHostedRoom(activePlayer.id).catch(() => {});
    }
  };

  const handleCreateFriendRoom = async () => {
    if (isRoomSubmitting) return;
    clearAiTimers();
    clearRollTimers();
    setIsRoomSubmitting(true);
    gameModeRef.current = 'friend';
    setGameMode('friend');
    setWaiting(true);
    setGameStarted(false);
    setJoinError(null);
    setChatMessages([]);
    try {
      await cleanupActiveRoomBeforeSwitch();
      const maxP = selectedGame === 'ludo' || selectedGame === 'tank_battle' ? 4 : 2;
      const room = await createFirestoreGameRoom(selectedGame, maxP, activePlayer, false);
      currentRoomRef.current = room;
      setCurrentRoom(room);
      attachFirestoreRoomSubscription(room.roomCode);
      setIsModeSelectOpen(false);
      setIsLobbyOpen(true);
    } catch (err: any) {
      setWaiting(false);
      setJoinError(err?.message || 'Could not create private room. Please try again.');
    } finally {
      setIsRoomSubmitting(false);
    }
  };

  const handleResetFriendRoomCode = async () => {
    if (isRoomSubmitting || !currentRoom) return;
    setIsRoomSubmitting(true);
    setWaiting(true);
    setGameStarted(false);
    setJoinError(null);
    const oldCode = currentRoom.roomCode;
    const maxP = currentRoom.maxPlayers || (selectedGame === 'ludo' || selectedGame === 'tank_battle' ? 4 : 2);
    try {
      detachRoomSubscription();
      multiplayerSocket.leaveRoom(oldCode, activePlayer.id);
      const room = await createFirestoreGameRoom(selectedGame, maxP, activePlayer, {
        isPublicMatch: false,
        isOpenGroup: false,
        recycleRoomCode: oldCode,
      });
      currentRoomRef.current = room;
      setCurrentRoom(room);
      attachFirestoreRoomSubscription(room.roomCode);
      showRewardToast(`New 4-digit room code generated: #${room.roomCode}`);
    } catch (err: any) {
      setJoinError(err?.message || 'Could not generate a new room code.');
    } finally {
      setIsRoomSubmitting(false);
    }
  };

  const handleCreateOpenGroupRoom = async (activeSeatLimit: number) => {
    if (isRoomSubmitting) return;
    clearAiTimers();
    clearRollTimers();
    setIsRoomSubmitting(true);
    gameModeRef.current = 'open_group';
    setGameMode('open_group');
    setWaiting(false);
    setGameStarted(true);
    setJoinError(null);
    setChatMessages([]);
    try {
      await cleanupActiveRoomBeforeSwitch();
      const room = await createFirestoreGameRoom(selectedGame, 999, activePlayer, {
        isPublicMatch: true,
        isOpenGroup: true,
        activeSeatLimit,
      });
      currentRoomRef.current = room;
      setCurrentRoom(room);
      attachFirestoreRoomSubscription(room.roomCode);
      setIsModeSelectOpen(false);
      setIsLobbyOpen(false);
      const initQuizSeed =
        typeof (room.boardState || room.gameState)?.questionSeed === 'number'
          ? (room.boardState || room.gameState).questionSeed
          : undefined;
      resetChess(false);
      resetLudo(false);
      resetQuiz(false, initQuizSeed);
      resetSnakeLadder(false);
      resetCarromState(false);
      resetSpinState();
      resetTruthDare();
      resetTankBattleState(false);
      showRewardToast(
        `Open Group #${room.roomCode} live (${activeSeatLimit} active seats · unlimited waiting queue)!`
      );
    } catch (err: any) {
      setGameStarted(false);
      setJoinError(err?.message || 'Could not create Open Group room.');
    } finally {
      setIsRoomSubmitting(false);
    }
  };

  const handleJoinFriendRoom = async (code: string) => {
    if (isRoomSubmitting) return;
    clearAiTimers();
    clearRollTimers();
    setIsRoomSubmitting(true);
    setJoinError(null);
    setChatMessages([]);
    try {
      const cleanCode = code.trim().replace(/^#/, '').replace(/[^a-zA-Z0-9_\-]/g, '');
      if (currentRoomRef.current && currentRoomRef.current.roomCode !== cleanCode) {
        await cleanupActiveRoomBeforeSwitch();
      }
      const room = await joinFirestoreGameRoom(cleanCode, undefined, activePlayer);
      const started = isRoomMatchStarted(room);
      const nextMode = room.isOpenGroup ? 'open_group' : 'friend';
      gameModeRef.current = nextMode;
      setGameMode(nextMode);
      setSelectedGame(room.gameId as GameId);
      setSubView('play');
      currentRoomRef.current = room;
      setCurrentRoom(room);
      setWaiting(!started);
      setGameStarted(started);
      attachFirestoreRoomSubscription(room.roomCode);
      setIsModeSelectOpen(false);
      if (started) {
        const initQuizSeed =
          typeof (room.boardState || room.gameState)?.questionSeed === 'number'
            ? (room.boardState || room.gameState).questionSeed
            : undefined;
        setIsLobbyOpen(false);
        resetChess(false);
        resetLudo(false);
        resetQuiz(false, initQuizSeed);
        resetSnakeLadder(false);
        resetCarromState(false);
        resetSpinState();
        resetTruthDare();
        resetTankBattleState(false);
      } else {
        setIsLobbyOpen(true);
      }
      if (room.waitingPlayers?.some((w) => isSameUserId(w.id, activePlayer.id))) {
        showRewardToast(
          `Active seats full — you joined the Waiting Seat queue in Room #${room.roomCode}!`
        );
      }
      const hydratedState = room.boardState || room.gameState;
      if (hydratedState && Object.keys(hydratedState).filter((k) => !k.startsWith('_')).length > 0) {
        const lastAction =
          room.gameId === 'ludo'
            ? 'LUDO_MOVE'
            : room.gameId === 'chess'
            ? 'CHESS_MOVE'
            : room.gameId === 'snake_ladder'
            ? 'SL_MOVE'
            : room.gameId === 'carrom'
            ? 'CARROM_MOVE'
            : room.gameId === 'quiz'
            ? 'QUIZ_MOVE'
            : room.gameId === 'spin_wheel'
            ? 'SPIN_MOVE'
            : room.gameId === 'truth_dare'
            ? 'TD_MOVE'
            : room.gameId === 'tank_battle'
            ? 'TANK_MOVE'
            : 'TTT_MOVE';
        applySyncedMoveState(lastAction, hydratedState);
      }
    } catch (err: any) {
      if (socketConnected) {
        multiplayerSocket.joinRoom(code, selectedGame, activePlayer);
      }
      setJoinError(err?.message || `Room #${code} not found. Please check the 4-digit code.`);
    } finally {
      setIsRoomSubmitting(false);
    }
  };

  const handleJoinFriendRoomRef = useRef(handleJoinFriendRoom);
  handleJoinFriendRoomRef.current = handleJoinFriendRoom;

  // Auto-join any invited room triggered from Notifications Drawer, DM bubble, or URL hash
  useEffect(() => {
    if (!pendingGameInvite?.roomId) return;
    const { roomId } = pendingGameInvite;
    clearPendingGameInvite();
    setSubView('play');
    void handleJoinFriendRoomRef.current(roomId);
  }, [pendingGameInvite, clearPendingGameInvite]);

  const handleSendDirectInviteInLobby = async (friend: UserProfile): Promise<boolean> => {
    if (!currentRoom) return false;
    const gameMeta = APP_CONFIG.games.find((g) => g.id === currentRoom.gameId);
    try {
      await sendGameInviteToFriend({
        fromUser: {
          id: activePlayer.id,
          fullName: activePlayer.name,
          avatarUrl: activePlayer.avatar,
          contactNumber: currentUser?.contactNumber || '',
        },
        friend: {
          id: friend.id,
          fullName: friend.fullName,
          avatarUrl: friend.avatarUrl,
          contactNumber: friend.contactNumber || '',
        },
        roomId: currentRoom.roomCode,
        gameId: currentRoom.gameId,
        gameName: gameMeta?.name || 'Multiplayer Game',
      });
      showRewardToast(`Invite sent to ${friend.fullName} for Room #${currentRoom.roomCode}!`);
      return true;
    } catch {
      return false;
    }
  };

  const handleInviteFriendAndStart = async (friend: UserProfile) => {
    if (isRoomSubmitting || invitingFriendId) return;
    clearAiTimers();
    clearRollTimers();
    setInvitingFriendId(friend.id);
    setIsRoomSubmitting(true);
    gameModeRef.current = 'friend';
    setGameMode('friend');
    setWaiting(true);
    setGameStarted(false);
    setJoinError(null);
    setChatMessages([]);
    try {
      await cleanupActiveRoomBeforeSwitch();
      const maxP = selectedGame === 'ludo' || selectedGame === 'tank_battle' ? 4 : 2;
      const room = await createFirestoreGameRoom(selectedGame, maxP, activePlayer, false);
      currentRoomRef.current = room;
      setCurrentRoom(room);
      attachFirestoreRoomSubscription(room.roomCode);
      setIsModeSelectOpen(false);
      setIsLobbyOpen(true);
      const gameMeta = APP_CONFIG.games.find((g) => g.id === selectedGame);
      try {
        await sendGameInviteToFriend({
          fromUser: {
            id: activePlayer.id,
            fullName: activePlayer.name,
            avatarUrl: activePlayer.avatar,
            contactNumber: currentUser?.contactNumber || '',
          },
          friend: {
            id: friend.id,
            fullName: friend.fullName,
            avatarUrl: friend.avatarUrl,
            contactNumber: friend.contactNumber || '',
          },
          roomId: room.roomCode,
          gameId: selectedGame,
          gameName: gameMeta?.name || 'Multiplayer Game',
        });
        showRewardToast(
          `Room #${room.roomCode} created & invite sent to ${friend.fullName}!`
        );
      } catch {
        showRewardToast(`Room #${room.roomCode} created! Share the 4-digit code with ${friend.fullName}.`);
      }
    } catch (err: any) {
      setWaiting(false);
      setJoinError(err?.message || 'Could not create room and invite friend.');
    } finally {
      setIsRoomSubmitting(false);
      setInvitingFriendId(null);
    }
  };

  const handlePlayRandom = async () => {
    if (isRoomSubmitting) return;
    clearAiTimers();
    clearRollTimers();
    setIsRoomSubmitting(true);
    gameModeRef.current = 'random';
    setGameMode('random');
    setWaiting(true);
    setGameStarted(false);
    setJoinError(null);
    setChatMessages([]);
    try {
      await cleanupActiveRoomBeforeSwitch();
      const maxP = 2;
      const { room, matchedExisting } = await quickMatchFirestoreRoom(
        selectedGame,
        maxP,
        activePlayer
      );
      const isMatchedNow = matchedExisting || isRoomMatchStarted(room);

      setIsModeSelectOpen(false);
      setIsLobbyOpen(false);
      setSubView('play');
      currentRoomRef.current = room;
      setCurrentRoom(room);
      setWaiting(!isMatchedNow);
      setGameStarted(isMatchedNow);
      setIsMatchmakingOpen(!isMatchedNow);
      attachFirestoreRoomSubscription(room.roomCode);

      if (isMatchedNow) {
        lastMatchToastRoomRef.current = room.roomCode;
        const initQuizSeed =
          typeof (room.boardState || room.gameState)?.questionSeed === 'number'
            ? (room.boardState || room.gameState).questionSeed
            : undefined;
        resetChess(false);
        resetLudo(false);
        resetQuiz(false, initQuizSeed);
        resetSnakeLadder(false);
        resetCarromState(false);
        resetSpinState();
        resetTruthDare();
        resetTankBattleState(false);
        const displayCode =
          room.roomCode.length > 8 ? room.roomCode.slice(0, 6).toUpperCase() : room.roomCode;
        soundFx.playWin();
        showRewardToast(`Match found! Connected to Room #${displayCode}`);
      }
    } catch (err: any) {
      setWaiting(false);
      setGameStarted(false);
      setJoinError(err?.message || 'Quick matchmaking failed. Please try again.');
    } finally {
      setIsRoomSubmitting(false);
    }
  };

  const handlePlayAI = (diff: AIDifficulty) => {
    clearAiTimers();
    clearRollTimers();
    void releasePublicQueueSlotIfOwner(
      selectedGameRef.current,
      activePlayer.id,
      currentRoomRef.current?.roomCode
    );
    void leaveMatchmakingQueue(activePlayer.id);
    detachRoomSubscription();
    gameModeRef.current = 'ai';
    currentRoomRef.current = null;
    setGameMode('ai');
    setAiDifficulty(diff);
    setCurrentRoom(null);
    setWaiting(false);
    setGameStarted(true);
    setIsModeSelectOpen(false);
    setIsLobbyOpen(false);
    setIsMatchmakingOpen(false);
    resetChess(false);
    resetLudo(false);
    resetQuiz(false);
    resetSnakeLadder(false);
    resetCarromState(false);
    resetSpinState();
    resetTruthDare();
    resetTankBattleState(false);
  };

  const handleStartRoomGame = async () => {
    if (!currentRoom) return;
    clearAiTimers();
    clearRollTimers();
    const initQuizSeed =
      typeof (currentRoom.boardState || currentRoom.gameState)?.questionSeed === 'number'
        ? (currentRoom.boardState || currentRoom.gameState).questionSeed
        : undefined;
    resetChess(false);
    resetLudo(false);
    resetQuiz(false, initQuizSeed);
    resetSnakeLadder(false);
    resetCarromState(false);
    resetSpinState();
    resetTruthDare();
    resetTankBattleState(false);
    setWaiting(false);
    setGameStarted(true);
    setIsLobbyOpen(false);
    setIsMatchmakingOpen(false);
    const firstTurnId = currentRoom.players[0]?.id || currentRoom.hostId;
    multiplayerSocket.startGame(currentRoom.roomCode);
    await startFirestoreGameRoom(currentRoom.roomCode, {}, firstTurnId).catch(() => {});
  };

  const handleKickPlayer = async (playerId: string) => {
    if (!currentRoom) return;
    multiplayerSocket.kickPlayer(currentRoom.roomCode, playerId);
    await kickOrLeaveFirestoreRoom(currentRoom.roomCode, playerId);
  };

  const handleLeaveRoom = async () => {
    clearAiTimers();
    clearRollTimers();
    await releasePublicQueueSlotIfOwner(
      selectedGameRef.current,
      activePlayer.id,
      currentRoomRef.current?.roomCode
    ).catch(() => {});
    await leaveMatchmakingQueue(activePlayer.id).catch(() => {});
    detachRoomSubscription();
    if (currentRoom) {
      multiplayerSocket.leaveRoom(currentRoom.roomCode, activePlayer.id);
      await kickOrLeaveFirestoreRoom(currentRoom.roomCode, activePlayer.id);
    }
    currentRoomRef.current = null;
    gameModeRef.current = 'ai';
    setCurrentRoom(null);
    setWaiting(false);
    setGameStarted(false);
    setIsLobbyOpen(false);
    setIsMatchmakingOpen(false);
    setIsHostPanelOpen(false);
    setActiveCallType(null);
    setGameMode('ai');
  };

  const handleFallbackToAI = async () => {
    clearAiTimers();
    clearRollTimers();
    await releasePublicQueueSlotIfOwner(
      selectedGameRef.current,
      activePlayer.id,
      currentRoomRef.current?.roomCode
    ).catch(() => {});
    await leaveMatchmakingQueue(activePlayer.id).catch(() => {});
    detachRoomSubscription();
    if (currentRoom) {
      multiplayerSocket.leaveRoom(currentRoom.roomCode, activePlayer.id);
      await kickOrLeaveFirestoreRoom(currentRoom.roomCode, activePlayer.id);
    }
    setActiveCallType(null);
    handlePlayAI(aiDifficulty);
  };

  const handlePlayBotNow = async () => {
    const room = currentRoomRef.current;
    if (!room) {
      await handleFallbackToAI();
      return;
    }
    clearAiTimers();
    clearRollTimers();
    try {
      const localPlayer = activePlayerRef.current;
      const botPlayer = {
        id: 'bot_demo_smart_ai',
        name: 'Smart AI Bot',
        avatar: APP_CONFIG.logoUrl,
      };
      await releasePublicQueueSlotIfOwner(
        selectedGameRef.current,
        localPlayer.id,
        room.roomCode
      ).catch(() => {});
      await leaveMatchmakingQueue(localPlayer.id).catch(() => {});
      const botRoom = await activateDemoOpponentInRoom(
        room.roomCode,
        selectedGameRef.current,
        botPlayer
      );
      if (botRoom) {
        awardedMatchRef.current.tictactoe = false;
        resetChess(false);
        resetLudo(false);
        resetQuiz(false);
        resetSnakeLadder(false);
        resetCarromState(false);
        resetSpinState();
        resetTruthDare();
        resetTankBattleState(false);
        setSubView('play');
        currentRoomRef.current = botRoom;
        setCurrentRoom(botRoom);
        setWaiting(false);
        setGameStarted(true);
        setIsModeSelectOpen(false);
        setIsLobbyOpen(false);
        setIsMatchmakingOpen(false);
        soundFx.playWin();
        showRewardToast(`Matched with ${botPlayer.name} — Game On!`);
        return;
      }
    } catch {
      // Fall back to local AI if room update fails
    }
    await handleFallbackToAI();
  };

  // --------------------------------------------------------------------------
  // In-Game Chat, Reactions, Moderation & Call Actions
  // --------------------------------------------------------------------------
  const handleSendInGameMessage = async (text?: string, imageUrl?: string) => {
    if (isHostMutedMyChat) {
      soundFx.playError();
      showRewardToast('Your chat access was restricted by the Room Host.');
      return;
    }
    const roomCode = currentRoom?.roomCode || 'LOCAL_ROOM';
    const msg = {
      senderId: activePlayer.id,
      senderName: activePlayer.name,
      senderAvatar: activePlayer.avatar,
      text,
      imageUrl,
    };

    if (currentRoom) {
      multiplayerSocket.sendChatMessage(roomCode, msg);
      const res = await sendFirestoreRoomChat(roomCode, msg);
      if (res.restricted) {
        soundFx.playError();
        showRewardToast('Your chat access was restricted by the Room Host.');
      }
    } else {
      setChatMessages((prev) => [
        ...prev,
        {
          id: `msg_${Date.now()}`,
          roomCode,
          ...msg,
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        },
      ]);
    }
  };

  const handleSendReaction = async (emoji: string) => {
    const id = `rx_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    spawnFloatingReaction(id, emoji, activePlayer.name);
    soundFx.playTick();

    if (currentRoom) {
      multiplayerSocket.sendReaction(currentRoom.roomCode, {
        id,
        emoji,
        senderId: activePlayer.id,
        senderName: activePlayer.name,
        createdAtMs: Date.now(),
      });
      await sendFirestoreRoomReaction(currentRoom.roomCode, {
        emoji,
        senderId: activePlayer.id,
        senderName: activePlayer.name,
      });
    }
  };

  const handleHostToggleVoiceMute = async (targetPlayerId: string) => {
    if (!currentRoom || !isRoomHost) return;
    const prev = currentRoom.mutedVoiceIds || [];
    const nextVoice = prev.includes(targetPlayerId)
      ? prev.filter((id) => id !== targetPlayerId)
      : [...prev, targetPlayerId];
    const nextChat = currentRoom.mutedChatIds || [];

    setCurrentRoom((r) => (r ? { ...r, mutedVoiceIds: nextVoice } : r));
    multiplayerSocket.hostUpdateModeration(currentRoom.roomCode, nextVoice, nextChat);
    await hostUpdateRoomModeration(currentRoom.roomCode, activePlayer.id, {
      mutedVoiceIds: nextVoice,
      mutedChatIds: nextChat,
    });
  };

  const handleHostToggleChatMute = async (targetPlayerId: string) => {
    if (!currentRoom || !isRoomHost) return;
    const prev = currentRoom.mutedChatIds || [];
    const nextChat = prev.includes(targetPlayerId)
      ? prev.filter((id) => id !== targetPlayerId)
      : [...prev, targetPlayerId];
    const nextVoice = currentRoom.mutedVoiceIds || [];

    setCurrentRoom((r) => (r ? { ...r, mutedChatIds: nextChat } : r));
    multiplayerSocket.hostUpdateModeration(currentRoom.roomCode, nextVoice, nextChat);
    await hostUpdateRoomModeration(currentRoom.roomCode, activePlayer.id, {
      mutedVoiceIds: nextVoice,
      mutedChatIds: nextChat,
    });
  };

  const handleHostRotatePlayers = async (nextActiveIds: string[]) => {
    if (!currentRoom || !isRoomHost) return;
    clearAiTimers();
    clearRollTimers();
    resetChess(false);
    resetLudo(false);
    resetQuiz(false);
    resetSnakeLadder(false);
    resetCarromState(false);
    resetSpinState();
    resetTruthDare();

    multiplayerSocket.hostRotatePlayers(currentRoom.roomCode, nextActiveIds, {});
    await hostRotateRoomPlayers(currentRoom.roomCode, activePlayer.id, nextActiveIds, {});
    showRewardToast('Host rotated players & started the next round!');
  };

  const handleToggleMutePlayer = (playerId: string) => {
    setMutedPlayerIds((prev) =>
      prev.includes(playerId) ? prev.filter((id) => id !== playerId) : [...prev, playerId]
    );
  };

  const handleStartCall = (type: 'voice' | 'video') => {
    setActiveCallType(type);
    if (currentRoom) {
      multiplayerSocket.sendCallSignal(
        currentRoom.roomCode,
        { type: 'CALL_START' },
        undefined,
        activePlayer.id,
        type
      );
    }
  };

  const handleEndCall = () => {
    if (currentRoom) {
      multiplayerSocket.sendCallSignal(
        currentRoom.roomCode,
        { type: 'CALL_END' },
        undefined,
        activePlayer.id
      );
    }
    setActiveCallType(null);
  };

  // GAME 1: TIC TAC TOE -> Handled directly via TicTacToeGame.tsx (Firestore Single Source of Truth)

  // --------------------------------------------------------------------------
  // GAME 2: LUDO FULL RULES LOGIC
  // --------------------------------------------------------------------------
  const scheduleNextLudoAI = useCallback(
    (
      nextTurn: 0 | 1 | 2 | 3,
      tokensSnap: number[][],
      logSnap: string[],
      sixesCount: number
    ) => {
      if (gameModeRef.current !== 'ai' || currentRoomRef.current || nextTurn === 0) return;
      registerAiTimer(() => {
        if (gameModeRef.current !== 'ai' || currentRoomRef.current) return;
        const roll = Math.floor(Math.random() * 6) + 1;
        soundFx.playDice();
        setLudoDice(roll);
        const color = LUDO_COLORS[nextTurn];
        const newSixes = roll === 6 ? sixesCount + 1 : 0;

        if (newSixes >= 3) {
          const skipTurn = (((nextTurn + 1) % 4) as 0 | 1 | 2 | 3);
          const skipLog = [`🤖 ${color.name} rolled three 6s — turn forfeited!`, ...logSnap.slice(0, 4)];
          ludoStateRef.current = {
            tokens: tokensSnap,
            turn: skipTurn,
            dice: roll,
            phase: 'roll',
            legalTokens: [],
            consecutiveSixes: 0,
            winner: null,
            log: skipLog,
          };
          setLudoLog(skipLog);
          setLudoConsecutiveSixes(0);
          setLudoPhase('roll');
          setLudoLegalTokens([]);
          setLudoTurn(skipTurn);
          scheduleNextLudoAI(skipTurn, tokensSnap, skipLog, 0);
          return;
        }

        const tokenChoice = chooseLudoAIToken(tokensSnap, nextTurn, roll, aiDifficulty);
        if (tokenChoice === null) {
          const passTurn = (((nextTurn + 1) % 4) as 0 | 1 | 2 | 3);
          const passLog = [
            `🤖 ${color.name} rolled ${roll} (no legal move)`,
            ...logSnap.slice(0, 4),
          ];
          ludoStateRef.current = {
            tokens: tokensSnap,
            turn: passTurn,
            dice: roll,
            phase: 'roll',
            legalTokens: [],
            consecutiveSixes: 0,
            winner: null,
            log: passLog,
          };
          setLudoLog(passLog);
          setLudoConsecutiveSixes(0);
          setLudoPhase('roll');
          setLudoLegalTokens([]);
          setLudoTurn(passTurn);
          scheduleNextLudoAI(passTurn, tokensSnap, passLog, 0);
          return;
        }

        const updated = tokensSnap.map((arr) => [...arr]);
        const cur = updated[nextTurn][tokenChoice];
        const nextPos = cur === -1 ? 0 : cur + roll;
        updated[nextTurn][tokenChoice] = nextPos;

        let capturedName = '';
        const globalSq = ludoLocalToGlobal(nextTurn, nextPos);
        if (globalSq !== null && !LUDO_SAFE_GLOBAL_INDICES.has(globalSq)) {
          for (let opp = 0; opp < 4; opp++) {
            if (opp === nextTurn) continue;
            updated[opp].forEach((opPos, oIdx) => {
              if (ludoLocalToGlobal(opp, opPos) === globalSq) {
                updated[opp][oIdx] = -1;
                capturedName = LUDO_COLORS[opp].name;
                soundFx.playCapture();
              }
            });
          }
        }

        const hasWon = updated[nextTurn].every((p) => p === 56);
        const moveText =
          cur === -1
            ? `🤖 ${color.name} rolled 6 → Token #${tokenChoice + 1} entered play!`
            : `🤖 ${color.name} rolled ${roll} → Token #${tokenChoice + 1} to ${nextPos}/56${
                capturedName ? ` (Captured ${capturedName}!)` : ''
              }`;
        const nextLog = [moveText, ...logSnap.slice(0, 4)];
        setLudoTokens(updated);
        setLudoLog(nextLog);

        if (hasWon) {
          ludoStateRef.current = {
            tokens: updated,
            turn: nextTurn,
            dice: roll,
            phase: 'finished',
            legalTokens: [],
            consecutiveSixes: 0,
            winner: nextTurn,
            log: nextLog,
          };
          setLudoWinner(nextTurn);
          setLudoPhase('finished');
          triggerGameAward('ludo', {
            gameId: 'ludo',
            gameName: 'Ludo',
            mode: 'ai',
            outcome: 'loss',
            pointsEarned: 10,
            scoreSummary: `${color.name} AI won Ludo`,
          });
          return;
        }

        const bonusRoll = roll === 6 || Boolean(capturedName) || nextPos === 56;
        const followingTurn = bonusRoll
          ? nextTurn
          : (((nextTurn + 1) % 4) as 0 | 1 | 2 | 3);
        const nextSixesVal = roll === 6 ? newSixes : 0;
        ludoStateRef.current = {
          tokens: updated,
          turn: followingTurn,
          dice: roll,
          phase: 'roll',
          legalTokens: [],
          consecutiveSixes: nextSixesVal,
          winner: null,
          log: nextLog,
        };
        setLudoPhase('roll');
        setLudoLegalTokens([]);
        setLudoTurn(followingTurn);
        setLudoConsecutiveSixes(nextSixesVal);

        if (followingTurn !== 0) {
          scheduleNextLudoAI(followingTurn, updated, nextLog, nextSixesVal);
        }
      }, 1000);
    },
    [aiDifficulty, registerAiTimer, triggerGameAward]
  );

  const getPlayerIdForLudoSeat = useCallback((seat: 0 | 1 | 2 | 3): string | undefined => {
    const room = currentRoomRef.current;
    if (!room) return undefined;
    const p1 = room.hostId || room.players[0]?.id || room.player1Id || undefined;
    const p2 = room.guestId || room.players[1]?.id || room.player2Id || undefined;
    if (room.players.length <= 2) {
      return seat === 0 ? p1 : seat === 2 ? p2 : undefined;
    }
    return room.players[seat]?.id;
  }, []);

  const executeLudoTokenMove = (
    playerIdx: 0 | 1 | 2 | 3,
    tokenIdx: number,
    rollVal: number,
    overrideSixes?: number,
    snapshotTokens?: number[][],
    snapshotLog?: string[]
  ) => {
    if (currentRoom && isWaitingSpectator) {
      soundFx.playError();
      return;
    }
    if (gameModeRef.current !== 'ai' && currentRoomRef.current) {
      const seatOwnerId = getPlayerIdForLudoSeat(playerIdx);
      if (!isAuthorizedTurnActor(seatOwnerId) || playerIdx !== myLudoSeat) {
        soundFx.playError();
        return;
      }
      if (
        overrideSixes === undefined &&
        (ludoStateRef.current.phase !== 'select' ||
          !ludoStateRef.current.legalTokens.includes(tokenIdx))
      ) {
        soundFx.playError();
        return;
      }
    }

    const baseTokens = snapshotTokens || ludoStateRef.current.tokens;
    const baseLog = snapshotLog || ludoStateRef.current.log;
    const updated = baseTokens.map((arr) => [...arr]);
    const cur = updated[playerIdx][tokenIdx];
    const nextPos = cur === -1 ? 0 : cur + rollVal;
    updated[playerIdx][tokenIdx] = nextPos;

    let capturedName = '';
    const globalSq = ludoLocalToGlobal(playerIdx, nextPos);
    if (globalSq !== null && !LUDO_SAFE_GLOBAL_INDICES.has(globalSq)) {
      for (let opp = 0; opp < 4; opp++) {
        if (opp === playerIdx) continue;
        updated[opp].forEach((opPos, oIdx) => {
          if (ludoLocalToGlobal(opp, opPos) === globalSq) {
            updated[opp][oIdx] = -1;
            capturedName = LUDO_COLORS[opp].name;
          }
        });
      }
    }

    if (capturedName || nextPos === 56) {
      soundFx.playCapture();
    } else {
      soundFx.playMove();
    }

    const color = LUDO_COLORS[playerIdx];
    const hasWon = updated[playerIdx].every((p) => p === 56);
    const moveText =
      cur === -1
        ? `${color.name} rolled 6 → Token #${tokenIdx + 1} entered the board!`
        : nextPos === 56
        ? `${color.name} Token #${tokenIdx + 1} reached Home! ★`
        : `${color.name} moved Token #${tokenIdx + 1} to step ${nextPos}/56${
            capturedName ? ` (Captured ${capturedName}!)` : ''
          }`;

    const newLog = [moveText, ...baseLog.slice(0, 4)];
    setLudoTokens(updated);
    setLudoLog(newLog);
    setLudoLegalTokens([]);

    if (hasWon) {
      ludoStateRef.current = {
        tokens: updated,
        turn: playerIdx,
        dice: rollVal,
        phase: 'finished',
        legalTokens: [],
        consecutiveSixes: 0,
        winner: playerIdx,
        log: newLog,
      };
      setLudoWinner(playerIdx);
      setLudoPhase('finished');
      soundFx.playWin();
      const playerWon = gameModeRef.current === 'ai' ? playerIdx === 0 : playerIdx === myLudoSeat;
      triggerGameAward('ludo', {
        gameId: 'ludo',
        gameName: 'Ludo',
        mode: gameModeRef.current,
        outcome: playerWon ? 'win' : 'loss',
        pointsEarned: playerWon ? 55 : 10,
        scoreSummary: `${color.name} won Ludo`,
      });
      if (currentRoomRef.current) {
        const ludoScores: Record<string, number> = {};
        currentRoomRef.current.players.forEach((p, idx) => {
          const seatIdx = currentRoomRef.current!.players.length <= 2 ? (idx === 0 ? 0 : 2) : idx;
          ludoScores[p.id] = (updated[seatIdx] || []).filter((pos) => pos === 56).length;
        });
        const winPlayerId = getPlayerIdForLudoSeat(playerIdx) || null;
        broadcastRoomMove(
          'LUDO_MOVE',
          {
            tokens: updated,
            turn: playerIdx,
            dice: rollVal,
            diceValue: rollVal,
            phase: 'finished',
            canRoll: false,
            canMove: false,
            legalTokens: [],
            consecutiveSixes: 0,
            log: newLog,
            winner: playerIdx,
          },
          winPlayerId || '',
          'finished',
          {
            scores: ludoScores,
            winnerId: winPlayerId,
            isDraw: false,
          }
        );
      }
      return;
    }

    const bonusRoll = rollVal === 6 || Boolean(capturedName) || nextPos === 56;
    const nextTurn = bonusRoll ? playerIdx : getNextActiveLudoTurn(playerIdx);
    const activeSixes = overrideSixes ?? ludoStateRef.current.consecutiveSixes;
    const nextSixes = bonusRoll && rollVal === 6 ? activeSixes : 0;

    ludoStateRef.current = {
      tokens: updated,
      turn: nextTurn,
      dice: rollVal,
      phase: 'roll',
      legalTokens: [],
      consecutiveSixes: nextSixes,
      winner: null,
      log: newLog,
    };
    setLudoPhase('roll');
    setLudoTurn(nextTurn);
    setLudoConsecutiveSixes(nextSixes);

    if (currentRoomRef.current) {
      broadcastRoomMove(
        'LUDO_MOVE',
        {
          tokens: updated,
          turn: nextTurn,
          dice: rollVal,
          diceValue: rollVal,
          phase: 'roll',
          canRoll: true,
          canMove: false,
          legalTokens: [],
          consecutiveSixes: nextSixes,
          log: newLog,
          winner: null,
        },
        getPlayerIdForLudoSeat(nextTurn),
        'playing'
      );
    }

    if (gameModeRef.current === 'ai' && !currentRoomRef.current && nextTurn !== 0) {
      scheduleNextLudoAI(nextTurn, updated, newLog, 0);
    }
  };

  const rollLudoDice = () => {
    if (ludoRolling || ludoStateRef.current.phase !== 'roll') return;
    if (currentRoom && isWaitingSpectator) {
      soundFx.playError();
      return;
    }
    if (gameMode === 'ai' && !currentRoom && ludoStateRef.current.turn !== 0) return;
    if (gameMode !== 'ai' && currentRoom) {
      if (!currentRoom.isOpenGroup && currentRoom.players.length < 2) {
        soundFx.playError();
        return;
      }
      const seatOwnerId = getPlayerIdForLudoSeat(ludoStateRef.current.turn);
      if (!isAuthorizedTurnActor(seatOwnerId) || ludoStateRef.current.turn !== myLudoSeat) {
        soundFx.playError();
        return;
      }
    }

    setLudoRolling(true);
    soundFx.playDice();

    if (ludoRollIntervalRef.current !== null) {
      window.clearInterval(ludoRollIntervalRef.current);
    }
    const interval = window.setInterval(() => {
      setLudoDice(Math.floor(Math.random() * 6) + 1);
    }, 65);
    ludoRollIntervalRef.current = interval;

    registerRollTimer(() => {
      window.clearInterval(interval);
      if (ludoRollIntervalRef.current === interval) {
        ludoRollIntervalRef.current = null;
      }
      const cur = ludoStateRef.current;
      if (
        gameModeRef.current !== 'ai' &&
        currentRoomRef.current &&
        (!isAuthorizedTurnActor(getPlayerIdForLudoSeat(cur.turn)) || cur.turn !== myLudoSeat)
      ) {
        setLudoRolling(false);
        return;
      }

      const roll = Math.floor(Math.random() * 6) + 1;
      setLudoDice(roll);
      setLudoRolling(false);

      const newSixes = roll === 6 ? cur.consecutiveSixes + 1 : 0;
      const color = LUDO_COLORS[cur.turn];

      if (newSixes >= 3) {
        const nextTurn = getNextActiveLudoTurn(cur.turn);
        const newLog = [
          `${color.name} rolled three 6s in a row — turn forfeited!`,
          ...cur.log.slice(0, 4),
        ];
        soundFx.playError();
        ludoStateRef.current = {
          tokens: cur.tokens,
          turn: nextTurn,
          dice: roll,
          phase: 'roll',
          legalTokens: [],
          consecutiveSixes: 0,
          winner: null,
          log: newLog,
        };
        setLudoLog(newLog);
        setLudoConsecutiveSixes(0);
        setLudoPhase('roll');
        setLudoLegalTokens([]);
        setLudoTurn(nextTurn);
        if (currentRoomRef.current) {
          broadcastRoomMove(
            'LUDO_MOVE',
            {
              tokens: cur.tokens,
              turn: nextTurn,
              dice: roll,
              diceValue: roll,
              phase: 'roll',
              canRoll: true,
              canMove: false,
              legalTokens: [],
              consecutiveSixes: 0,
              log: newLog,
              winner: null,
            },
            getPlayerIdForLudoSeat(nextTurn),
            'playing'
          );
        }
        if (gameModeRef.current === 'ai' && !currentRoomRef.current && nextTurn !== 0) {
          scheduleNextLudoAI(nextTurn, cur.tokens, newLog, 0);
        }
        return;
      }

      setLudoConsecutiveSixes(newSixes);
      const legal = getLegalLudoTokenIndices(cur.tokens[cur.turn], roll);

      if (legal.length === 0) {
        const nextTurn = getNextActiveLudoTurn(cur.turn);
        const newLog = [
          `${color.name} rolled ${roll} — no legal moves (need 6 to unlock or exact roll).`,
          ...cur.log.slice(0, 4),
        ];
        ludoStateRef.current = {
          tokens: cur.tokens,
          turn: nextTurn,
          dice: roll,
          phase: 'roll',
          legalTokens: [],
          consecutiveSixes: 0,
          winner: null,
          log: newLog,
        };
        setLudoLog(newLog);
        setLudoConsecutiveSixes(0);
        setLudoPhase('roll');
        setLudoLegalTokens([]);
        setLudoTurn(nextTurn);
        if (currentRoomRef.current) {
          broadcastRoomMove(
            'LUDO_MOVE',
            {
              tokens: cur.tokens,
              turn: nextTurn,
              dice: roll,
              diceValue: roll,
              phase: 'roll',
              canRoll: true,
              canMove: false,
              legalTokens: [],
              consecutiveSixes: 0,
              log: newLog,
              winner: null,
            },
            getPlayerIdForLudoSeat(nextTurn),
            'playing'
          );
        }
        if (gameModeRef.current === 'ai' && !currentRoomRef.current && nextTurn !== 0) {
          scheduleNextLudoAI(nextTurn, cur.tokens, newLog, 0);
        }
        return;
      }

      if (legal.length === 1) {
        executeLudoTokenMove(cur.turn, legal[0], roll, newSixes, cur.tokens, cur.log);
      } else {
        const selectLog = [
          `${color.name} rolled ${roll} — choose a highlighted token to move.`,
          ...cur.log.slice(0, 4),
        ];
        ludoStateRef.current = {
          tokens: cur.tokens,
          turn: cur.turn,
          dice: roll,
          phase: 'select',
          legalTokens: legal,
          consecutiveSixes: newSixes,
          winner: null,
          log: selectLog,
        };
        setLudoLog(selectLog);
        setLudoLegalTokens(legal);
        setLudoPhase('select');
        if (currentRoomRef.current) {
          broadcastRoomMove(
            'LUDO_MOVE',
            {
              tokens: cur.tokens,
              turn: cur.turn,
              dice: roll,
              diceValue: roll,
              phase: 'select',
              canRoll: false,
              canMove: true,
              legalTokens: legal,
              consecutiveSixes: newSixes,
              log: selectLog,
              winner: null,
            },
            getPlayerIdForLudoSeat(cur.turn),
            'playing'
          );
        }
      }
    }, 450);
  };

  // --------------------------------------------------------------------------
  // GAME 3: QUIZ BATTLE LOGIC (Simultaneous Firestore Sync + AI Rival + Award)
  // --------------------------------------------------------------------------
  const handleQuizNext = useCallback(
    (optIdx: number | null) => {
      if (selectedOption !== null || quizFinished) return;
      if (currentRoomRef.current && isWaitingSpectator) {
        soundFx.playError();
        return;
      }
      setSelectedOption(optIdx);

      const curr = quizQuestions[quizIndex];
      const earnedThisQ = optIdx === curr.answer ? 100 + Math.min(20, quizTimer) : 0;
      const nextPlayerScore = quizScore + earnedThisQ;
      if (earnedThisQ > 0) {
        soundFx.playWin();
      } else {
        soundFx.playError();
      }
      setQuizScore(nextPlayerScore);

      // Multiplayer Firestore transactional synchronization so concurrent answers never overwrite each other
      if (currentRoomRef.current && gameModeRef.current !== 'ai') {
        const room = currentRoomRef.current;
        const myId = activePlayerIdRef.current;
        const nextScores: Record<string, number> = {
          ...quizMultiplayerScores,
          [myId]: nextPlayerScore,
        };
        const currentQAnswers: Record<string, number | null> = {
          ...(quizAnswersByQ[quizIndex] || {}),
          [myId]: optIdx,
        };
        const nextAnswers: Record<number, Record<string, number | null>> = {
          ...quizAnswersByQ,
          [quizIndex]: currentQAnswers,
        };
        setQuizMultiplayerScores(nextScores);
        setQuizAnswersByQ(nextAnswers);

        const qIdxAtSubmit = quizIndex;
        void submitQuizAnswer({
          questionIndex: qIdxAtSubmit,
          optionIndex: optIdx,
          nextScore: nextPlayerScore,
          questions: quizQuestions,
          source: quizSource,
          questionSeed: quizSeed,
        }).then((txMerged) => {
          if (!currentRoomRef.current || currentRoomRef.current.roomCode !== room.roomCode) return;
          if (txMerged) {
            multiplayerSocket.sendMove(room.roomCode, 'QUIZ_MOVE', txMerged, '');
            if (txMerged.scores) setQuizMultiplayerScores(txMerged.scores);
            if (txMerged.answersByQ) setQuizAnswersByQ(txMerged.answersByQ);
            if (txMerged.finished) {
              setQuizFinished(true);
              const myFinal = Number(txMerged.scores?.[myId] ?? nextPlayerScore);
              const otherScores = Object.entries(txMerged.scores || {})
                .filter(([pid]) => pid !== myId)
                .map(([, val]) => Number(val || 0));
              const topOther = otherScores.length > 0 ? Math.max(...otherScores) : 0;
              const wonMatch = otherScores.length > 0 ? myFinal >= topOther : myFinal >= 300;
              const pts = wonMatch ? 55 : myFinal > 0 ? 25 : 10;
              triggerGameAward('quiz', {
                gameId: 'quiz',
                gameName: 'Quiz Battle',
                mode: gameModeRef.current,
                outcome: wonMatch ? 'win' : 'loss',
                pointsEarned: pts,
                scoreSummary:
                  otherScores.length > 0
                    ? `Scored ${myFinal} vs Opponent ${topOther}`
                    : `Scored ${myFinal} pts`,
              });
            } else if (typeof txMerged.index === 'number' && txMerged.index !== qIdxAtSubmit) {
              const targetIdx = txMerged.index;
              setQuizIndex((prevIdx) => {
                if (prevIdx !== targetIdx) {
                  setSelectedOption(null);
                  setQuizTimer(15);
                }
                return targetIdx;
              });
            }
            return;
          }
          // Fallback if transaction returned null (e.g., transient offline state)
          const activeParticipants = room.players.map((p) => p.id);
          const allAnswered =
            activeParticipants.length <= 1 ||
            activeParticipants.every((pid) => currentQAnswers[pid] !== undefined);
          const isLastQ = qIdxAtSubmit >= quizQuestions.length - 1;
          const nextIdx = allAnswered && !isLastQ ? qIdxAtSubmit + 1 : qIdxAtSubmit;
          const nextFin = allAnswered && isLastQ;
          broadcastRoomMove(
            'QUIZ_MOVE',
            {
              questions: quizQuestions,
              source: quizSource,
              index: nextIdx,
              currentQuestionIndex: nextIdx,
              questionSeed: quizSeed,
              scores: nextScores,
              answersByQ: nextAnswers,
              finished: nextFin,
            } satisfies QuizSyncedState,
            '',
            nextFin ? 'finished' : 'playing',
            { bypassTurnGuard: true }
          );
        });
        return;
      }

      let nextAiScore = quizAiScore;
      if (gameMode === 'ai') {
        const aiPick = getQuizAIMove(curr.answer, curr.options.length, aiDifficulty);
        if (aiPick.choice === curr.answer) {
          nextAiScore += 105;
        }
        setQuizAiScore(nextAiScore);
      }

      registerAiTimer(() => {
        if (gameModeRef.current !== 'ai' && currentRoomRef.current) return;
        if (quizIndex < quizQuestions.length - 1) {
          setQuizIndex((idx) => idx + 1);
          setSelectedOption(null);
          setQuizTimer(15);
        } else {
          setQuizFinished(true);
          const wonMatch = nextPlayerScore >= nextAiScore;
          const pts = wonMatch ? 55 : nextPlayerScore > 0 ? 25 : 10;
          triggerGameAward('quiz', {
            gameId: 'quiz',
            gameName: 'Quiz Battle',
            mode: gameMode,
            outcome: wonMatch ? 'win' : 'loss',
            pointsEarned: pts,
            scoreSummary: `${nextPlayerScore} vs AI ${nextAiScore}`,
          });
        }
      }, 850);
    },
    [
      aiDifficulty,
      broadcastRoomMove,
      gameMode,
      isWaitingSpectator,
      quizAiScore,
      quizAnswersByQ,
      quizFinished,
      quizIndex,
      quizMultiplayerScores,
      quizQuestions,
      quizScore,
      quizSeed,
      quizSource,
      quizTimer,
      registerAiTimer,
      selectedOption,
      submitQuizAnswer,
      triggerGameAward,
    ]
  );

  useEffect(() => {
    if (
      selectedGame !== 'quiz' ||
      quizFinished ||
      selectedOption !== null ||
      subView !== 'play' ||
      (currentRoom && !currentRoom.isOpenGroup && waiting && !gameStarted) ||
      isWaitingSpectator
    ) {
      return;
    }
    const timer = window.setInterval(() => {
      setQuizTimer((t) => {
        if (t <= 1) {
          handleQuizNext(null);
          return 15;
        }
        return t - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [
    selectedGame,
    quizIndex,
    quizFinished,
    selectedOption,
    subView,
    currentRoom,
    waiting,
    gameStarted,
    isWaitingSpectator,
    handleQuizNext,
  ]);

  // --------------------------------------------------------------------------
  // GAME 4: CHESS LOGIC (Strict Legal Rules, Check/Checkmate/Stalemate, Promotion)
  // --------------------------------------------------------------------------
  const handleChessSquareClick = (r: number, c: number) => {
    if (chessStatus === 'checkmate' || chessStatus === 'stalemate' || chessAiThinking) return;

    if (gameMode === 'ai' && chessTurn === 'black') {
      soundFx.playError();
      return;
    }

    if (currentRoom && isWaitingSpectator) {
      soundFx.playError();
      return;
    }
    if (gameMode !== 'ai' && currentRoom) {
      const p1Id = currentRoom.hostId || currentRoom.players[0]?.id || currentRoom.player1Id || undefined;
      const p2Id = currentRoom.guestId || currentRoom.players[1]?.id || currentRoom.player2Id || undefined;
      const expectedPlayerId = chessTurn === 'white' ? p1Id : p2Id;
      const isWhitePlayer = isSameUserId(p1Id, activePlayer.id);
      const myColor = isWhitePlayer ? 'white' : 'black';
      if (myColor !== chessTurn || !isAuthorizedTurnActor(expectedPlayerId)) {
        soundFx.playError();
        return;
      }
    }

    const clickedPiece = chessBoard[r][c];
    const clickedColor = getPieceColor(clickedPiece);

    if (!selectedSquare) {
      if (clickedColor === chessTurn) {
        setSelectedSquare([r, c]);
        soundFx.playTick();
      } else if (clickedPiece) {
        soundFx.playError();
      }
      return;
    }

    const [sr, sc] = selectedSquare;
    if (sr === r && sc === c) {
      setSelectedSquare(null);
      return;
    }

    const legalTarget = validChessMoves.find((m) => m.to[0] === r && m.to[1] === c);
    if (!legalTarget) {
      if (clickedColor === chessTurn) {
        setSelectedSquare([r, c]);
        soundFx.playTick();
      } else {
        soundFx.playError();
        setSelectedSquare(null);
      }
      return;
    }

    const newBoard = applyChessMoveToBoard(chessBoard, legalTarget);
    const nextTurn: 'white' | 'black' = chessTurn === 'white' ? 'black' : 'white';
    const nextStatus = getChessGameStatus(newBoard, nextTurn);

    if (legalTarget.captured) {
      soundFx.playCapture();
    } else {
      soundFx.playMove();
    }

    const files = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    const fromCoord = `${files[sc]}${8 - sr}`;
    const toCoord = `${files[c]}${8 - r}`;
    const statusTag =
      nextStatus === 'checkmate'
        ? ' # CHECKMATE!'
        : nextStatus === 'check'
        ? ' + Check!'
        : nextStatus === 'stalemate'
        ? ' ½ Stalemate'
        : '';
    const promoTag = legalTarget.promotedTo ? `=${legalTarget.promotedTo}` : '';

    const newLog = [
      `${legalTarget.piece} ${fromCoord} → ${toCoord}${promoTag}${
        legalTarget.captured ? ` x${legalTarget.captured}` : ''
      }${statusTag}`,
      ...chessMoveLog.slice(0, 4),
    ];

    let winnerResult: 'white' | 'black' | 'draw' | null = null;
    if (nextStatus === 'checkmate') {
      winnerResult = chessTurn;
      soundFx.playWin();
      triggerGameAward('chess', {
        gameId: 'chess',
        gameName: 'Chess',
        mode: gameMode,
        outcome: 'win',
        pointsEarned: 60,
        scoreSummary: `Checkmate by ${chessTurn}`,
      });
    } else if (nextStatus === 'stalemate') {
      winnerResult = 'draw';
      triggerGameAward('chess', {
        gameId: 'chess',
        gameName: 'Chess',
        mode: gameMode,
        outcome: 'draw',
        pointsEarned: 20,
        scoreSummary: 'Stalemate Draw',
      });
    }

    const moveMeta = {
      from: [sr, sc] as [number, number],
      to: [r, c] as [number, number],
      piece: legalTarget.piece,
      captured: legalTarget.captured || null,
    };
    const nextCapturedPieces = {
      white:
        legalTarget.captured && chessTurn === 'white'
          ? [...chessCapturedPieces.white, legalTarget.captured]
          : chessCapturedPieces.white,
      black:
        legalTarget.captured && chessTurn === 'black'
          ? [...chessCapturedPieces.black, legalTarget.captured]
          : chessCapturedPieces.black,
    };

    setChessBoard(newBoard);
    setSelectedSquare(null);
    setChessTurn(nextTurn);
    setChessStatus(nextStatus);
    setChessWinner(winnerResult);
    setChessLastMove(moveMeta);
    setChessCapturedPieces(nextCapturedPieces);
    setChessMoveLog(newLog);

    if (currentRoom) {
      const p1Id = currentRoom.hostId || currentRoom.players[0]?.id || currentRoom.player1Id || undefined;
      const p2Id = currentRoom.guestId || currentRoom.players[1]?.id || currentRoom.player2Id || undefined;
      const nextTurnId = nextTurn === 'white' ? p1Id : p2Id;
      const winPlayerId =
        winnerResult === 'white'
          ? p1Id || null
          : winnerResult === 'black'
          ? p2Id || null
          : null;
      broadcastRoomMove(
        'CHESS_MOVE',
        {
          board: newBoard,
          turn: nextTurn,
          log: newLog,
          status: nextStatus,
          winner: winnerResult,
          lastMove: moveMeta,
          capturedPieces: nextCapturedPieces,
        },
        nextTurnId,
        winnerResult ? 'finished' : 'playing',
        winnerResult
          ? {
              winnerId: winPlayerId,
              isDraw: winnerResult === 'draw',
            }
          : undefined
      );
    }

    // AI Bot Move
    if (
      gameMode === 'ai' &&
      !currentRoom &&
      nextTurn === 'black' &&
      nextStatus !== 'checkmate' &&
      nextStatus !== 'stalemate'
    ) {
      setChessAiThinking(true);
      registerAiTimer(() => {
        if (gameModeRef.current !== 'ai' || currentRoomRef.current) {
          setChessAiThinking(false);
          return;
        }
        const aiMove = getChessAIMove(newBoard, aiDifficulty);
        if (aiMove) {
          const afterAiBoard = applyChessMoveToBoard(newBoard, aiMove);
          const aiNextStatus = getChessGameStatus(afterAiBoard, 'white');
          if (aiMove.captured) soundFx.playCapture();
          else soundFx.playMove();

          const [fsr, fsc] = aiMove.from;
          const [ftr, ftc] = aiMove.to;
          const aiTag =
            aiNextStatus === 'checkmate'
              ? ' # CHECKMATE!'
              : aiNextStatus === 'check'
              ? ' + Check!'
              : aiNextStatus === 'stalemate'
              ? ' ½ Stalemate'
              : '';

          const aiLog = [
            `🤖 ${aiMove.piece} ${files[fsc]}${8 - fsr} → ${files[ftc]}${8 - ftr}${
              aiMove.captured ? ` x${aiMove.captured}` : ''
            }${aiTag}`,
            ...newLog.slice(0, 4),
          ];

          let aiWinner: 'white' | 'black' | 'draw' | null = null;
          if (aiNextStatus === 'checkmate') {
            aiWinner = 'black';
            triggerGameAward('chess', {
              gameId: 'chess',
              gameName: 'Chess',
              mode: 'ai',
              outcome: 'loss',
              pointsEarned: 10,
              scoreSummary: `Checkmated by ${aiDifficulty} AI`,
            });
          } else if (aiNextStatus === 'stalemate') {
            aiWinner = 'draw';
            triggerGameAward('chess', {
              gameId: 'chess',
              gameName: 'Chess',
              mode: 'ai',
              outcome: 'draw',
              pointsEarned: 20,
              scoreSummary: 'Stalemate vs AI',
            });
          }

          setChessBoard(afterAiBoard);
          setChessTurn('white');
          setChessStatus(aiNextStatus);
          setChessWinner(aiWinner);
          setChessLastMove({
            from: aiMove.from,
            to: aiMove.to,
            piece: aiMove.piece,
            captured: aiMove.captured || null,
          });
          if (aiMove.captured) {
            setChessCapturedPieces({
              white: nextCapturedPieces.white,
              black: [...nextCapturedPieces.black, aiMove.captured],
            });
          }
          setChessMoveLog(aiLog);
        }
        setChessAiThinking(false);
      }, 1000);
    }
  };

  // --------------------------------------------------------------------------
  // GAME 5: SNAKE & LADDER LOGIC (Boustrophedon Board + 2P / AI Race)
  // --------------------------------------------------------------------------
  const executeSnakeLadderRoll = useCallback(
    (side: 'p1' | 'p2', currentPositions?: { p1: number; p2: number }) => {
      if (slRolling || slStateRef.current.finished) return;
      if (currentRoomRef.current && isWaitingSpectator) {
        soundFx.playError();
        return;
      }
      if (gameModeRef.current !== 'ai' && currentRoomRef.current) {
        const room = currentRoomRef.current;
        const p1Id = room.hostId || room.players[0]?.id || room.player1Id || undefined;
        const p2Id = room.guestId || room.players[1]?.id || room.player2Id || undefined;
        const expectedSeatId = side === 'p1' ? p1Id : p2Id;
        const mySide = isSameUserId(p1Id, activePlayerIdRef.current) ? 'p1' : 'p2';
        if (side !== mySide || !isAuthorizedTurnActor(expectedSeatId)) {
          soundFx.playError();
          return;
        }
      }
      setSlRolling(true);
      soundFx.playDice();

      if (slRollIntervalRef.current !== null) {
        window.clearInterval(slRollIntervalRef.current);
      }
      const interval = window.setInterval(() => {
        setSlDice(Math.floor(Math.random() * 6) + 1);
      }, 65);
      slRollIntervalRef.current = interval;

      registerRollTimer(() => {
        window.clearInterval(interval);
        if (slRollIntervalRef.current === interval) {
          slRollIntervalRef.current = null;
        }
        const room = currentRoomRef.current;
        if (gameModeRef.current !== 'ai' && room) {
          const p1Id = room.hostId || room.players[0]?.id || room.player1Id || undefined;
          const p2Id = room.guestId || room.players[1]?.id || room.player2Id || undefined;
          const expectedSeatId = side === 'p1' ? p1Id : p2Id;
          if (!isAuthorizedTurnActor(expectedSeatId)) {
            setSlRolling(false);
            return;
          }
        }
        if (gameModeRef.current === 'ai' && !room && side === 'p2' && slStateRef.current.finished) {
          setSlRolling(false);
          return;
        }

        const basePositions = currentPositions || slStateRef.current.positions;
        const roll = Math.floor(Math.random() * 6) + 1;
        setSlDice(roll);
        setSlRolling(false);

        const label =
          side === 'p1'
            ? room?.players[0]?.name || 'Player 1 (Blue 📍)'
            : gameModeRef.current === 'ai'
            ? 'AI Bot (Amber ⭐)'
            : room?.players[1]?.name || 'Player 2 (Amber ⭐)';
        const startPos = basePositions[side];
        let nextPos = startPos + roll;
        let msg = `${label} rolled ${roll}: moved ${startPos} → ${nextPos}`;

        if (nextPos > 100) {
          nextPos = startPos;
          msg = `${label} rolled ${roll} — needs exact ${100 - startPos} to finish on 100!`;
        } else if (SL_LADDERS[nextPos]) {
          const to = SL_LADDERS[nextPos];
          msg = `🪜 ${label} rolled ${roll} → climbed ladder ${nextPos} to ${to}!`;
          nextPos = to;
          soundFx.playWin();
        } else if (SL_SNAKES[nextPos]) {
          const to = SL_SNAKES[nextPos];
          msg = `🐍 ${label} rolled ${roll} → snake bite at ${nextPos}! Slid to ${to}.`;
          nextPos = to;
          soundFx.playError();
        } else {
          soundFx.playMove();
        }

        const updatedPos = { ...basePositions, [side]: nextPos };
        setSlPositions(updatedPos);

        if (nextPos === 100) {
          slStateRef.current = { positions: updatedPos, turn: side, finished: true };
          setSlFinished(true);
          soundFx.playWin();
          const p1Id = room?.hostId || room?.players[0]?.id || room?.player1Id || '';
          const p2Id = room?.guestId || room?.players[1]?.id || room?.player2Id || '';
          const mySide = room ? (isSameUserId(p1Id, activePlayerIdRef.current) ? 'p1' : 'p2') : 'p1';
          const playerWon = side === mySide;
          setSlMessage(
            playerWon
              ? '🏆 You reached Square 100! +50 JIT Points awarded!'
              : `🏁 ${label} reached Square 100 first! +10 Participation Points`
          );
          triggerGameAward('snake_ladder', {
            gameId: 'snake_ladder',
            gameName: 'Snake & Ladder',
            mode: gameModeRef.current,
            outcome: playerWon ? 'win' : 'loss',
            pointsEarned: playerWon ? 50 : 10,
            scoreSummary: playerWon ? 'Reached 100 First' : `${label} finished first`,
          });

          if (room) {
            const winnerId = (side === 'p1' ? p1Id : p2Id) || null;
            const slScores: Record<string, number> = {
              ...(p1Id ? { [p1Id]: updatedPos.p1 } : {}),
              ...(p2Id ? { [p2Id]: updatedPos.p2 } : {}),
            };
            broadcastRoomMove(
              'SL_MOVE',
              {
                positions: updatedPos,
                playerPositions: updatedPos,
                turn: side,
                dice: roll,
                diceValue: roll,
                message: msg,
                finished: true,
              },
              winnerId || '',
              'finished',
              {
                scores: slScores,
                winnerId,
                isDraw: false,
              }
            );
          }
          return;
        }

        const nextTurn: 'p1' | 'p2' = roll === 6 ? side : side === 'p1' ? 'p2' : 'p1';
        slStateRef.current = { positions: updatedPos, turn: nextTurn, finished: false };
        setSlTurn(nextTurn);
        const finalMsg = roll === 6 ? `${msg} (Bonus roll for 6!)` : msg;
        setSlMessage(finalMsg);

        if (room) {
          const p1Id = room.hostId || room.players[0]?.id || room.player1Id || '';
          const p2Id = room.guestId || room.players[1]?.id || room.player2Id || '';
          const nextTurnId = nextTurn === 'p1' ? p1Id : p2Id;
          const slScores: Record<string, number> = {
            ...(p1Id ? { [p1Id]: updatedPos.p1 } : {}),
            ...(p2Id ? { [p2Id]: updatedPos.p2 } : {}),
          };
          broadcastRoomMove(
            'SL_MOVE',
            {
              positions: updatedPos,
              playerPositions: updatedPos,
              turn: nextTurn,
              dice: roll,
              diceValue: roll,
              message: finalMsg,
              finished: false,
            },
            nextTurnId,
            'playing',
            { scores: slScores }
          );
        }

        if (gameModeRef.current === 'ai' && !room && nextTurn === 'p2') {
          registerAiTimer(() => {
            if (gameModeRef.current === 'ai' && !currentRoomRef.current) {
              executeSnakeLadderRoll('p2', updatedPos);
            }
          }, 1000);
        }
      }, 450);
    },
    [
      broadcastRoomMove,
      isAuthorizedTurnActor,
      isWaitingSpectator,
      registerAiTimer,
      registerRollTimer,
      slRolling,
      triggerGameAward,
    ]
  );

  // Automated 1000ms Smart AI Bot Turn Execution for Bot Match rooms (`seats[turnIndex].isBot`)
  const botRoomCode = currentRoom?.roomCode || '';
  const botRoomStatus = currentRoom?.status || '';
  const botRoomStarted = isRoomMatchStarted(currentRoom);
  const botRoomHostId =
    currentRoom?.hostId || currentRoom?.players[0]?.id || currentRoom?.player1Id || '';
  const botRoomGuestId =
    currentRoom?.guestId || currentRoom?.players[1]?.id || currentRoom?.player2Id || '';
  const botRoomTurnId =
    currentRoom?.turnUid || currentRoom?.currentTurn || currentRoom?.currentTurnUserId || '';
  const botRoomMoveId = currentRoom?.lastMove?.moveId || '';
  const botRoomTurnIndex =
    typeof currentRoom?.currentTurnIndex === 'number'
      ? currentRoom.currentTurnIndex
      : typeof currentRoom?.turnIndex === 'number'
      ? currentRoom.turnIndex
      : 0;
  const botRoomSeats =
    currentRoom?.seats && currentRoom.seats.length > 0 ? currentRoom.seats : [];
  const botActiveTurnSeatIdx = resolveTurnIndexFromUid(botRoomSeats, botRoomTurnId);
  const botActiveTurnSeat = botRoomSeats[botActiveTurnSeatIdx];
  const isBotTurnActive = Boolean(
    botRoomTurnId &&
      (botActiveTurnSeat
        ? botActiveTurnSeat.isBot || isBotPlayerId(botActiveTurnSeat.uid)
        : isBotPlayerId(botRoomTurnId))
  );
  const botActorName =
    botActiveTurnSeat?.name || currentRoom?.players[1]?.name || 'Smart AI Bot';

  useEffect(() => {
    if (!botRoomCode || botRoomStatus === 'finished' || !botRoomStarted) {
      return;
    }
    if (!botRoomHostId || !isSameUserId(botRoomHostId, activePlayer.id) || !isBotTurnActive || !botRoomTurnId) {
      return;
    }
    if (selectedGame !== 'snake_ladder' && selectedGame !== 'ludo' && selectedGame !== 'chess') {
      return;
    }

    const turnLockKey = `${botRoomCode}:${selectedGame}:${botRoomTurnId}:${botRoomMoveId || botRoomTurnIndex}`;
    if (botTurnLockRef.current === turnLockKey) {
      return;
    }

    const botActorId = botRoomTurnId || botRoomGuestId;
    const p1Id = botRoomHostId;
    const timer = window.setTimeout(() => {
      const liveRoom = currentRoomRef.current;
      const liveTurnId =
        liveRoom?.turnUid || liveRoom?.currentTurn || liveRoom?.currentTurnUserId || '';
      if (
        !liveRoom ||
        liveRoom.roomCode !== botRoomCode ||
        liveRoom.status === 'finished' ||
        !isSameUserId(liveTurnId, botRoomTurnId) ||
        botTurnLockRef.current === turnLockKey
      ) {
        return;
      }
      botTurnLockRef.current = turnLockKey;
      const liveBoard = liveRoom.boardState || liveRoom.gameState;
      const liveSeats = liveRoom.seats && liveRoom.seats.length > 0 ? liveRoom.seats : [];
      const liveSeatIdx = resolveTurnIndexFromUid(liveSeats, liveTurnId);

      if (selectedGame === 'snake_ladder') {
        const livePositions =
          liveBoard?.playerPositions ||
          liveBoard?.positions ||
          (liveRoom.pieces &&
          typeof liveRoom.pieces === 'object' &&
          !Array.isArray(liveRoom.pieces)
            ? (liveRoom.pieces as { p1: number; p2: number })
            : null) ||
          slStateRef.current.positions;
        if (slStateRef.current.finished || liveBoard?.finished) return;
        const basePositions = livePositions;
        const roll = Math.floor(Math.random() * 6) + 1;
        soundFx.playDice();
        setSlDice(roll);
        const startPos = basePositions.p2;
        let nextPos = startPos + roll;
        let msg = `${botActorName} (Amber ⭐) rolled ${roll}: moved ${startPos} → ${nextPos}`;
        if (nextPos > 100) {
          nextPos = startPos;
          msg = `${botActorName} rolled ${roll} — needs exact ${100 - startPos} to finish on 100!`;
        } else if (SL_LADDERS[nextPos]) {
          const to = SL_LADDERS[nextPos];
          msg = `🪜 ${botActorName} rolled ${roll} → climbed ladder ${nextPos} to ${to}!`;
          nextPos = to;
          soundFx.playMove();
        } else if (SL_SNAKES[nextPos]) {
          const to = SL_SNAKES[nextPos];
          msg = `🐍 ${botActorName} rolled ${roll} → snake bite at ${nextPos}! Slid to ${to}.`;
          nextPos = to;
          soundFx.playError();
        } else {
          soundFx.playMove();
        }
        const updatedPos = { ...basePositions, p2: nextPos };
        const slScores: Record<string, number> = {
          [p1Id]: updatedPos.p1,
          [botActorId]: updatedPos.p2,
        };
        setSlPositions(updatedPos);

        if (nextPos === 100) {
          slStateRef.current = { positions: updatedPos, turn: 'p2', finished: true };
          setSlFinished(true);
          setSlMessage(`🏁 ${botActorName} reached Square 100 first! +10 Participation Points`);
          triggerGameAward('snake_ladder', {
            gameId: 'snake_ladder',
            gameName: 'Snake & Ladder',
            mode: gameModeRef.current,
            outcome: 'loss',
            pointsEarned: 10,
            scoreSummary: `${botActorName} finished first`,
          });
          broadcastRoomMove(
            'SL_MOVE',
            {
              positions: updatedPos,
              playerPositions: updatedPos,
              turn: 'p2',
              dice: roll,
              diceValue: roll,
              message: msg,
              finished: true,
              byPlayerId: botActorId,
            },
            botActorId,
            'finished',
            {
              bypassTurnGuard: true,
              actorIdOverride: botActorId,
              scores: slScores,
              winnerId: botActorId,
              isDraw: false,
            }
          );
          return;
        }

        const nextTurn: 'p1' | 'p2' = roll === 6 ? 'p2' : 'p1';
        const nextTurnId = nextTurn === 'p2' ? botActorId : p1Id;
        const finalMsg = roll === 6 ? `${msg} (Bonus roll for 6!)` : msg;
        slStateRef.current = { positions: updatedPos, turn: nextTurn, finished: false };
        setSlTurn(nextTurn);
        setSlMessage(finalMsg);
        broadcastRoomMove(
          'SL_MOVE',
          {
            positions: updatedPos,
            playerPositions: updatedPos,
            turn: nextTurn,
            dice: roll,
            diceValue: roll,
            message: finalMsg,
            finished: false,
            byPlayerId: botActorId,
          },
          nextTurnId,
          'playing',
          {
            bypassTurnGuard: true,
            actorIdOverride: botActorId,
            scores: slScores,
          }
        );
        return;
      }

      if (selectedGame === 'ludo') {
        const cur = ludoStateRef.current;
        const activeTokens = Array.isArray(liveBoard?.tokens)
          ? liveBoard.tokens
          : Array.isArray(liveRoom.pieces)
          ? liveRoom.pieces
          : cur.tokens;
        const activeLog = Array.isArray(liveBoard?.log) ? liveBoard.log : cur.log;
        const activeSixes =
          typeof liveBoard?.consecutiveSixes === 'number'
            ? liveBoard.consecutiveSixes
            : cur.consecutiveSixes;
        const seatCount = Math.max(2, liveRoom.players.length);
        const botSeat: 0 | 1 | 2 | 3 =
          seatCount <= 2 ? 2 : ((Math.max(1, liveSeatIdx) % 4) as 0 | 1 | 2 | 3);
        const liveWinner = liveBoard?.winner !== undefined ? liveBoard.winner : cur.winner;
        if (liveWinner !== null && liveWinner !== undefined) return;
        const roll = Math.floor(Math.random() * 6) + 1;
        soundFx.playDice();
        setLudoDice(roll);
        const color = LUDO_COLORS[botSeat];
        const newSixes = roll === 6 ? activeSixes + 1 : 0;

        const nextHumanOrBotIdx = seatCount <= 2 ? 0 : (liveSeatIdx + 1) % seatCount;
        const nextSeatUid =
          seatCount <= 2
            ? p1Id
            : liveRoom.players[nextHumanOrBotIdx]?.id || liveSeats[nextHumanOrBotIdx]?.uid || p1Id;
        const nextSeatLudo: 0 | 1 | 2 | 3 =
          seatCount <= 2 ? 0 : (nextHumanOrBotIdx as 0 | 1 | 2 | 3);

        if (newSixes >= 3) {
          const skipLog = [
            `${botActorName} (${color.name}) rolled three 6s — turn forfeited!`,
            ...activeLog.slice(0, 4),
          ];
          ludoStateRef.current = {
            tokens: activeTokens,
            turn: nextSeatLudo,
            dice: roll,
            phase: 'roll',
            legalTokens: [],
            consecutiveSixes: 0,
            winner: null,
            log: skipLog,
          };
          setLudoLog(skipLog);
          setLudoConsecutiveSixes(0);
          setLudoPhase('roll');
          setLudoLegalTokens([]);
          setLudoTurn(nextSeatLudo);
          broadcastRoomMove(
            'LUDO_MOVE',
            {
              tokens: activeTokens,
              turn: nextSeatLudo,
              dice: roll,
              diceValue: roll,
              phase: 'roll',
              canRoll: true,
              canMove: false,
              legalTokens: [],
              consecutiveSixes: 0,
              log: skipLog,
              winner: null,
              byPlayerId: botActorId,
            },
            nextSeatUid,
            'playing',
            { bypassTurnGuard: true, actorIdOverride: botActorId }
          );
          return;
        }

        const tokenChoice = chooseLudoAIToken(activeTokens, botSeat, roll, aiDifficulty);
        if (tokenChoice === null) {
          const passLog = [
            `${botActorName} (${color.name}) rolled ${roll} (no legal move).`,
            ...activeLog.slice(0, 4),
          ];
          ludoStateRef.current = {
            tokens: activeTokens,
            turn: nextSeatLudo,
            dice: roll,
            phase: 'roll',
            legalTokens: [],
            consecutiveSixes: 0,
            winner: null,
            log: passLog,
          };
          setLudoLog(passLog);
          setLudoConsecutiveSixes(0);
          setLudoPhase('roll');
          setLudoLegalTokens([]);
          setLudoTurn(nextSeatLudo);
          broadcastRoomMove(
            'LUDO_MOVE',
            {
              tokens: activeTokens,
              turn: nextSeatLudo,
              dice: roll,
              diceValue: roll,
              phase: 'roll',
              canRoll: true,
              canMove: false,
              legalTokens: [],
              consecutiveSixes: 0,
              log: passLog,
              winner: null,
              byPlayerId: botActorId,
            },
            nextSeatUid,
            'playing',
            { bypassTurnGuard: true, actorIdOverride: botActorId }
          );
          return;
        }

        const updated = activeTokens.map((arr: number[]) => [...arr]);
        const prevPos = updated[botSeat][tokenChoice];
        const nextPos = prevPos === -1 ? 0 : prevPos + roll;
        updated[botSeat][tokenChoice] = nextPos;

        let capturedName = '';
        const globalSq = ludoLocalToGlobal(botSeat, nextPos);
        if (globalSq !== null && !LUDO_SAFE_GLOBAL_INDICES.has(globalSq)) {
          for (let opp = 0; opp < 4; opp++) {
            if (opp === botSeat) continue;
            updated[opp].forEach((opPos: number, oIdx: number) => {
              if (ludoLocalToGlobal(opp, opPos) === globalSq) {
                updated[opp][oIdx] = -1;
                capturedName = LUDO_COLORS[opp].name;
                soundFx.playCapture();
              }
            });
          }
        }
        if (!capturedName) soundFx.playMove();

        const hasWon = updated[botSeat].every((p: number) => p === 56);
        const moveText =
          prevPos === -1
            ? `${botActorName} rolled 6 → Token #${tokenChoice + 1} entered the board!`
            : nextPos === 56
            ? `${botActorName} Token #${tokenChoice + 1} reached Home! ★`
            : `${botActorName} rolled ${roll} → Token #${tokenChoice + 1} to ${nextPos}/56${
                capturedName ? ` (Captured ${capturedName}!)` : ''
              }`;
        const nextLog = [moveText, ...activeLog.slice(0, 4)];
        setLudoTokens(updated);
        setLudoLog(nextLog);
        setLudoLegalTokens([]);

        if (hasWon) {
          ludoStateRef.current = {
            tokens: updated,
            turn: botSeat,
            dice: roll,
            phase: 'finished',
            legalTokens: [],
            consecutiveSixes: 0,
            winner: botSeat,
            log: nextLog,
          };
          setLudoWinner(botSeat);
          setLudoPhase('finished');
          triggerGameAward('ludo', {
            gameId: 'ludo',
            gameName: 'Ludo',
            mode: gameModeRef.current,
            outcome: 'loss',
            pointsEarned: 10,
            scoreSummary: `${botActorName} won Ludo`,
          });
          broadcastRoomMove(
            'LUDO_MOVE',
            {
              tokens: updated,
              turn: botSeat,
              dice: roll,
              diceValue: roll,
              phase: 'finished',
              canRoll: false,
              canMove: false,
              legalTokens: [],
              consecutiveSixes: 0,
              log: nextLog,
              winner: botSeat,
              byPlayerId: botActorId,
            },
            botActorId,
            'finished',
            {
              bypassTurnGuard: true,
              actorIdOverride: botActorId,
              scores: {
                [p1Id]: updated[0].filter((pos: number) => pos === 56).length,
                [botActorId]: updated[botSeat].filter((pos: number) => pos === 56).length,
              },
              winnerId: botActorId,
              isDraw: false,
            }
          );
          return;
        }

        const bonusRoll = roll === 6 || Boolean(capturedName) || nextPos === 56;
        const nextSeat: 0 | 1 | 2 | 3 = bonusRoll ? botSeat : nextSeatLudo;
        const nextTurnId = bonusRoll ? botActorId : nextSeatUid;
        const nextSixesVal = bonusRoll && roll === 6 ? newSixes : 0;
        ludoStateRef.current = {
          tokens: updated,
          turn: nextSeat,
          dice: roll,
          phase: 'roll',
          legalTokens: [],
          consecutiveSixes: nextSixesVal,
          winner: null,
          log: nextLog,
        };
        setLudoPhase('roll');
        setLudoTurn(nextSeat);
        setLudoConsecutiveSixes(nextSixesVal);
        broadcastRoomMove(
          'LUDO_MOVE',
          {
            tokens: updated,
            turn: nextSeat,
            dice: roll,
            diceValue: roll,
            phase: 'roll',
            canRoll: true,
            canMove: false,
            legalTokens: [],
            consecutiveSixes: nextSixesVal,
            log: nextLog,
            winner: null,
            byPlayerId: botActorId,
          },
          nextTurnId,
          'playing',
          { bypassTurnGuard: true, actorIdOverride: botActorId }
        );
        return;
      }

      if (selectedGame === 'chess') {
        const curChess = chessStateRef.current;
        const activeChessBoard = Array.isArray(liveBoard?.board)
          ? liveBoard.board
          : Array.isArray(liveRoom.pieces)
          ? liveRoom.pieces
          : curChess.board;
        const activeChessWinner =
          liveBoard?.winner !== undefined ? liveBoard.winner : curChess.winner;
        const activeChessLog = Array.isArray(liveBoard?.log)
          ? liveBoard.log
          : curChess.moveLog;
        const activeCaptured =
          liveBoard?.capturedPieces && typeof liveBoard.capturedPieces === 'object'
            ? liveBoard.capturedPieces
            : curChess.capturedPieces;
        if (activeChessWinner) return;

        const aiMove = getChessAIMove(activeChessBoard, aiDifficulty);
        if (!aiMove) return;
        const afterAiBoard = applyChessMoveToBoard(activeChessBoard, aiMove);
        const aiNextStatus = getChessGameStatus(afterAiBoard, 'white');
        if (aiMove.captured) soundFx.playCapture();
        else soundFx.playMove();

        const files = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
        const [fsr, fsc] = aiMove.from;
        const [ftr, ftc] = aiMove.to;
        const aiTag =
          aiNextStatus === 'checkmate'
            ? ' # CHECKMATE!'
            : aiNextStatus === 'check'
            ? ' + Check!'
            : aiNextStatus === 'stalemate'
            ? ' ½ Stalemate'
            : '';
        const aiLog = [
          `${botActorName}: ${aiMove.piece} ${files[fsc]}${8 - fsr} → ${files[ftc]}${8 - ftr}${
            aiMove.captured ? ` x${aiMove.captured}` : ''
          }${aiTag}`,
          ...activeChessLog.slice(0, 4),
        ];
        const moveMeta = {
          from: aiMove.from,
          to: aiMove.to,
          piece: aiMove.piece,
          captured: aiMove.captured || null,
        };
        const nextCaptured = aiMove.captured
          ? {
              white: Array.isArray(activeCaptured?.white) ? activeCaptured.white : [],
              black: [
                ...(Array.isArray(activeCaptured?.black) ? activeCaptured.black : []),
                aiMove.captured,
              ],
            }
          : activeCaptured;

        let aiWinner: 'white' | 'black' | 'draw' | null = null;
        if (aiNextStatus === 'checkmate') {
          aiWinner = 'black';
          triggerGameAward('chess', {
            gameId: 'chess',
            gameName: 'Chess',
            mode: gameModeRef.current,
            outcome: 'loss',
            pointsEarned: 10,
            scoreSummary: `Checkmated by ${botActorName}`,
          });
        } else if (aiNextStatus === 'stalemate') {
          aiWinner = 'draw';
          triggerGameAward('chess', {
            gameId: 'chess',
            gameName: 'Chess',
            mode: gameModeRef.current,
            outcome: 'draw',
            pointsEarned: 20,
            scoreSummary: `Stalemate vs ${botActorName}`,
          });
        }

        setChessBoard(afterAiBoard);
        setSelectedSquare(null);
        setChessTurn('white');
        setChessStatus(aiNextStatus);
        setChessWinner(aiWinner);
        setChessLastMove(moveMeta);
        setChessCapturedPieces(nextCaptured);
        setChessMoveLog(aiLog);

        broadcastRoomMove(
          'CHESS_MOVE',
          {
            board: afterAiBoard,
            turn: 'white',
            log: aiLog,
            status: aiNextStatus,
            winner: aiWinner,
            lastMove: moveMeta,
            capturedPieces: nextCaptured,
            byPlayerId: botActorId,
          },
          aiWinner ? (aiWinner === 'black' ? botActorId : '') : p1Id,
          aiWinner ? 'finished' : 'playing',
          {
            bypassTurnGuard: true,
            actorIdOverride: botActorId,
            ...(aiWinner
              ? {
                  winnerId: aiWinner === 'black' ? botActorId : null,
                  isDraw: aiWinner === 'draw',
                }
              : {}),
          }
        );
      }
    }, 1000);

    return () => window.clearTimeout(timer);
  }, [
    activePlayer.id,
    aiDifficulty,
    botActorName,
    botRoomCode,
    botRoomGuestId,
    botRoomHostId,
    botRoomMoveId,
    botRoomStarted,
    botRoomStatus,
    botRoomTurnId,
    botRoomTurnIndex,
    broadcastRoomMove,
    isBotTurnActive,
    selectedGame,
    triggerGameAward,
  ]);

  // Automated 1000ms Smart AI Bot Answer for Quiz Battle (`isBotMatch` / bot seat)
  const quizIsBotOpponent = Boolean(
    currentRoom?.seats?.some((s) => isSameUserId(s.uid, botRoomGuestId) && s.isBot) ||
      isBotPlayerId(botRoomGuestId)
  );
  const quizIsBotRoomMatch = Boolean(currentRoom?.isBotMatch || quizIsBotOpponent);
  const quizBotAlreadyAnswered = Boolean(
    botRoomGuestId && (quizAnswersByQ[quizIndex] || {})[botRoomGuestId] !== undefined
  );
  const quizHasCurrentQ = Boolean(quizQuestions[quizIndex]);

  useEffect(() => {
    if (
      selectedGame !== 'quiz' ||
      !botRoomCode ||
      quizFinished ||
      !botRoomStarted ||
      !quizIsBotRoomMatch ||
      !botRoomHostId ||
      !isSameUserId(botRoomHostId, activePlayer.id) ||
      !quizIsBotOpponent ||
      quizBotAlreadyAnswered ||
      !quizHasCurrentQ
    ) {
      return;
    }

    const qIdxAtBotRun = quizIndex;
    const p1Id = botRoomHostId;
    const p2Id = botRoomGuestId;
    const quizLockKey = `${botRoomCode}:${qIdxAtBotRun}:${p2Id}`;
    if (quizBotLockRef.current === quizLockKey) {
      return;
    }

    const timer = window.setTimeout(() => {
      const liveRoom = currentRoomRef.current;
      const curQuiz = quizStateRef.current;
      const currQ = curQuiz.questions[qIdxAtBotRun];
      if (
        !liveRoom ||
        liveRoom.roomCode !== botRoomCode ||
        !currQ ||
        quizBotLockRef.current === quizLockKey
      ) {
        return;
      }
      quizBotLockRef.current = quizLockKey;
      const aiPick = getQuizAIMove(currQ.answer, currQ.options.length, aiDifficulty);
      const prevBotScore = Number(curQuiz.multiplayerScores[p2Id] ?? 0);
      const nextBotScore = prevBotScore + (aiPick.choice === currQ.answer ? 105 : 0);
      const botMoveId = `${p2Id}_quiz_${qIdxAtBotRun}_${Date.now()}`;

      void pushFirestoreQuizAnswer(botRoomCode, {
        actorId: p2Id,
        questionIndex: qIdxAtBotRun,
        selectedOption: aiPick.choice,
        newPlayerScore: nextBotScore,
        questions: curQuiz.questions,
        source: curQuiz.source,
        questionSeed: curQuiz.seed,
        moveId: botMoveId,
        moveSeq: qIdxAtBotRun + 1,
      }).then((txMerged) => {
        if (!txMerged || !currentRoomRef.current || currentRoomRef.current.roomCode !== botRoomCode) {
          return;
        }
        if (txMerged.scores) setQuizMultiplayerScores(txMerged.scores);
        if (txMerged.answersByQ) setQuizAnswersByQ(txMerged.answersByQ);
        if (txMerged.finished) {
          setQuizFinished(true);
          const myFinal = Number(txMerged.scores?.[p1Id] ?? curQuiz.score);
          const botFinal = Number(txMerged.scores?.[p2Id] ?? nextBotScore);
          const wonMatch = myFinal >= botFinal;
          triggerGameAward('quiz', {
            gameId: 'quiz',
            gameName: 'Quiz Battle',
            mode: gameModeRef.current,
            outcome: wonMatch ? 'win' : 'loss',
            pointsEarned: wonMatch ? 55 : myFinal > 0 ? 25 : 10,
            scoreSummary: `Scored ${myFinal} vs Opponent ${botFinal}`,
          });
        } else if (typeof txMerged.index === 'number' && txMerged.index !== qIdxAtBotRun) {
          const targetIdx = txMerged.index;
          setQuizIndex((prevIdx) => {
            if (prevIdx !== targetIdx) {
              setSelectedOption(null);
              setQuizTimer(15);
            }
            return targetIdx;
          });
        }
      });
    }, 1000);

    return () => window.clearTimeout(timer);
  }, [
    activePlayer.id,
    aiDifficulty,
    botRoomCode,
    botRoomGuestId,
    botRoomHostId,
    botRoomStarted,
    quizBotAlreadyAnswered,
    quizFinished,
    quizHasCurrentQ,
    quizIndex,
    quizIsBotOpponent,
    quizIsBotRoomMatch,
    selectedGame,
    triggerGameAward,
  ]);

  // --------------------------------------------------------------------------
  // Instructions Helper (exhaustive across all 7 GameIds)
  // --------------------------------------------------------------------------
  const getInstructions = (gameId: GameId): string[] => {
    switch (gameId) {
      case 'ludo':
        return [
          'Each player controls 4 tokens from the corner Yard to the center Home Triangle.',
          'Roll a 6 to unlock a token from the Yard. Rolling three 6s in a row forfeits the turn.',
          'Landing on an opponent outside Star (★) squares captures their token back to Yard.',
          'Exact roll required to reach step 56 (Home). First player with all 4 tokens home wins!',
        ];
      case 'tictactoe':
        return [
          'Place X and O marks on a 3x3 grid.',
          'Align 3 marks horizontally, vertically, or diagonally to win (+25 to +35 JIT Points).',
          'Play against Easy, Medium, or Hard (Minimax) AI or a friend via 4-digit room code.',
        ];
      case 'quiz':
        return [
          'Answer 6 randomized Science, Tech, and General Knowledge questions within 15 seconds each.',
          'Faster correct answers earn extra speed bonus points against the AI challenger.',
          'Win matches to earn up to +55 JIT Points directly synced to your Firebase leaderboard.',
        ];
      case 'chess':
        return [
          'Full international chess rules: legal piece movement, check, checkmate, and stalemate detection.',
          'Tap any piece on your turn to see green legal move dots and red capture highlights.',
          'Pawns reaching the final rank automatically promote to a Queen.',
        ];
      case 'snake_ladder':
        return [
          'Race from Square 1 (bottom-left) to Square 100 (top-left) following the numbered zigzag path.',
          'Rolling a 6 grants a bonus roll! Land on Ladders to climb up and avoid Snakes.',
          'Exact roll required to land on Square 100 and claim +50 JIT Points.',
        ];
      case 'carrom':
        return [
          'Adjust Striker position, aim angle (or tap directly on the board), and strike power.',
          'Pocket White coins (+10), Black coins (+10 for opponent), and the Red Queen (+30).',
          'Pocketing your own coin keeps your turn! Striker pocketing deducts -5 foul.',
        ];
      case 'spin_wheel':
        return [
          'Enjoy 3 complimentary Lucky Spins every day.',
          'Spin the wheel to win between +10 and +200 JACKPOT JIT Points!',
          'All won points sync straight to your Firebase profile and Global Leaderboard.',
        ];
      case 'truth_dare':
        return [
          'Host an Open Group room where unlimited friends can join! Overflow members enjoy Voice, Chat & Reactions in the Waiting Seat.',
          'Spin for the next spotlight player, choose Truth or Dare, and pick System Choice or write your Own Choice challenge.',
          'Completing a round earns +15 JIT Points and logs into live round history. Hosts can rotate Waiting Seat players any time!',
        ];
      case 'tank_battle':
        return [
          'Drive your armored tank across the 1600x1200 arena using WASD/Arrow keys (PC) or the touch Virtual Joystick (Mobile). Press Space or FIRE to blast.',
          'Use Brick Walls as destructible cover, cross the 3 River Bridges, hide inside Green Bushes, and grab Shield, Rapid-Fire, Speed & Repair power-ups.',
          'Eliminate all enemy defenders to unlock the North Base Flag, then drive into the Flag Zone to capture it and win +45 to +60 JIT Points!',
        ];
    }
  };

  const boustrophedonSquares = useMemo(() => {
    const arr: number[] = [];
    for (let visualRow = 0; visualRow < 10; visualRow++) {
      const rowFromBottom = 9 - visualRow;
      for (let visualCol = 0; visualCol < 10; visualCol++) {
        const colInRow = rowFromBottom % 2 === 0 ? visualCol : 9 - visualCol;
        arr.push(rowFromBottom * 10 + colInRow + 1);
      }
    }
    return arr;
  }, []);

  return (
    <div className="space-y-5 max-w-4xl mx-auto w-full">
      {/* 1. Header Hero */}
      <section className="relative overflow-hidden rounded-3xl bg-gradient-to-r from-blue-700 via-indigo-700 to-purple-800 p-5 sm:p-7 text-white shadow-xl">
        <div className="relative z-10 flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="max-w-xl">
            <div className="flex items-center gap-2 mb-1.5">
              <Gamepad2 className="w-5 h-5 text-amber-300" />
              <span className="text-xs font-bold uppercase tracking-wider text-amber-300">
                JIT Gaming & Rewards Arena
              </span>
            </div>
            <h2 className="text-xl sm:text-2xl font-black tracking-tight mb-1.5">
              9 Playable Games · Live JIT Points
            </h2>
            <p className="text-xs sm:text-sm text-blue-100 leading-relaxed mb-3">
              Auto-Matchmaking, Open Group Truth & Dare, Waiting Seat Rotation, Live Emoji Reactions, and WebRTC Voice Chat.
            </p>

            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-black/45 rounded-xl text-xs font-semibold">
                {socketConnected || currentRoom || (typeof navigator !== 'undefined' && navigator.onLine) ? (
                  <>
                    <Wifi className="w-3.5 h-3.5 text-emerald-400" />
                    <span className="text-emerald-300">Live Realtime Active</span>
                  </>
                ) : (
                  <>
                    <WifiOff className="w-3.5 h-3.5 text-amber-300" />
                    <span>Offline / AI Ready</span>
                  </>
                )}
              </div>

              <button
                type="button"
                onClick={() => setIsModeSelectOpen(true)}
                className="px-3.5 py-1.5 bg-amber-400 hover:bg-amber-500 text-slate-950 font-bold text-xs rounded-xl shadow-md transition-colors min-h-[34px]"
              >
                Change Game Mode
              </button>

              <button
                type="button"
                onClick={() => {
                  const next = !soundMuted;
                  soundFx.muted = next;
                  setSoundMuted(next);
                }}
                aria-label={soundMuted ? 'Unmute game sounds' : 'Mute game sounds'}
                className="p-2 bg-white/15 hover:bg-white/25 rounded-xl text-white transition-colors"
                title={soundMuted ? 'Unmute Sound FX' : 'Mute Sound FX'}
              >
                {soundMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
              </button>
            </div>
          </div>

          {/* Points Pill & Sub-View Toggle */}
          <div className="flex flex-col sm:items-end gap-2.5 shrink-0">
            <div className="px-4 py-2 bg-black/40 rounded-2xl border border-white/15 flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-amber-300" />
              <div className="text-left">
                <p className="text-[10px] text-blue-200 uppercase font-bold tracking-wider">
                  Your Balance
                </p>
                <p className="text-base font-black font-mono tabular-nums leading-tight">
                  {currentUser?.stats.rewardPoints ?? 0} Pts
                </p>
              </div>
            </div>

            <div className="flex p-1 bg-black/25 rounded-xl border border-white/10">
              <button
                type="button"
                onClick={() => setSubView('play')}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors flex items-center gap-1.5 ${
                  subView === 'play' ? 'bg-white text-slate-900 shadow-sm' : 'text-white/80 hover:text-white'
                }`}
              >
                <Gamepad2 className="w-3.5 h-3.5" />
                <span>Play Games</span>
              </button>
              <button
                type="button"
                onClick={() => setSubView('leaderboard')}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors flex items-center gap-1.5 ${
                  subView === 'leaderboard'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-white/80 hover:text-white'
                }`}
              >
                <Trophy className="w-3.5 h-3.5 text-amber-500" />
                <span>Leaderboard</span>
              </button>
            </div>
          </div>
        </div>
      </section>

      {rewardBanner && (
        <div className="p-3.5 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 rounded-2xl flex items-center justify-between gap-3 text-xs font-bold text-emerald-800 dark:text-emerald-200 animate-in fade-in">
          <div className="flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-amber-500 shrink-0" />
            <span>{rewardBanner}</span>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('wallet')}
            className="underline text-emerald-700 dark:text-emerald-300 shrink-0"
          >
            View Wallet
          </button>
        </div>
      )}

      {subView === 'leaderboard' ? (
        <LeaderboardPanel />
      ) : (
        <>
          {/* 2. Choose Game Strip with Custom Logos */}
          <div>
            <div className="flex items-center justify-between mb-2.5 px-1">
              <h3 className="text-base font-bold text-slate-900 dark:text-white">
                Choose Game
              </h3>
              <button
                type="button"
                onClick={() => setInstructionsGame(selectedGame)}
                className="text-xs text-blue-600 dark:text-blue-400 font-semibold flex items-center gap-1 hover:underline"
              >
                <Info className="w-3.5 h-3.5" />
                <span>How to Play</span>
              </button>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {APP_CONFIG.games.map((g) => {
                const gid = g.id as GameId;
                const isSelected = selectedGame === gid;
                return (
                  <button
                    key={g.id}
                    type="button"
                    onClick={() => {
                      setSelectedGame(gid);
                      setSubView('play');
                      setIsModeSelectOpen(true);
                    }}
                    className={`p-2.5 rounded-2xl border text-left transition-all min-h-[56px] flex items-center gap-2.5 active:scale-[0.98] touch-manipulation ${
                      isSelected
                        ? 'bg-blue-600 text-white border-blue-600 shadow-md'
                        : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:border-blue-400'
                    }`}
                  >
                    <GameLogo gameId={gid} size="sm" />
                    <div className="min-w-0">
                      <p className="text-xs font-bold truncate leading-tight">{g.name}</p>
                      <p
                        className={`text-[10px] mt-0.5 truncate ${
                          isSelected ? 'text-blue-100' : 'text-slate-400'
                        }`}
                      >
                        {g.category}
                      </p>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 3. Active Playable Arena */}
          <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl p-3.5 sm:p-6 shadow-sm">
            {selectedGame !== 'spin_wheel' && (
              <GameActionBar
                gameMode={gameMode}
                roomCode={currentRoom?.roomCode}
                unreadChatCount={unreadChatCount}
                isCallActive={!!activeCallType || voiceChat.isMicEnabled}
                waitingCount={currentRoom?.waitingPlayers?.length || 0}
                activeCount={currentRoom?.players.length || 1}
                isHost={isRoomHost}
                onOpenChat={() => {
                  setIsChatOpen(true);
                  setUnreadChatCount(0);
                }}
                onStartVoiceCall={() => {
                  voiceChat.toggleMic();
                }}
                onStartVideoCall={() => handleStartCall('video')}
                onOpenMembers={() => setIsLobbyOpen(true)}
                onOpenHostPanel={() => setIsHostPanelOpen(true)}
                onInviteFriend={() => setIsLobbyOpen(true)}
                onLeaveRoom={handleLeaveRoom}
                aiDifficulty={aiDifficulty}
              />
            )}

            <InGameVoiceHud
              gameMode={gameMode}
              roomCode={currentRoom?.roomCode}
              isMicEnabled={voiceChat.isMicEnabled}
              isSpeakerEnabled={voiceChat.isSpeakerEnabled}
              isConnectingMic={voiceChat.isConnectingMic}
              isSpeaking={voiceChat.isSpeaking}
              isPushToTalk={voiceChat.isPushToTalk}
              isPttPressed={voiceChat.isPttPressed}
              isSpeakerDuckingActive={voiceChat.isSpeakerDuckingActive}
              isHostMutedMic={isHostMutedMyVoice}
              hostMutedVoiceIds={currentRoom?.mutedVoiceIds || []}
              voiceError={voiceChat.voiceError}
              voicePeers={voiceChat.voicePeers}
              localPlayerId={activePlayer.id}
              onToggleMic={voiceChat.toggleMic}
              onToggleSpeaker={voiceChat.toggleSpeaker}
              onTogglePushToTalk={voiceChat.togglePushToTalk}
              onSetPttPressed={voiceChat.setPttPressed}
              onClearError={voiceChat.clearVoiceError}
            />

            {currentRoom && isWaitingSpectator && (
              <div className="mb-4 p-3.5 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 rounded-2xl flex flex-wrap items-center justify-between gap-3 text-xs">
                <span className="text-amber-900 dark:text-amber-200 font-semibold">
                  Waiting Seat Active — You can watch live, talk in Voice, chat, and send emoji reactions until the Host rotates you in!
                </span>
                <button
                  type="button"
                  onClick={() => setIsHostPanelOpen(true)}
                  className="px-3 py-1.5 rounded-xl bg-white dark:bg-slate-800 border border-amber-300 dark:border-amber-700 font-bold text-amber-800 dark:text-amber-200 whitespace-nowrap"
                >
                  View Queue
                </button>
              </div>
            )}

            {currentRoom &&
              currentRoom.status === 'finished' &&
              isRoomHost &&
              (currentRoom.waitingPlayers?.length || 0) > 0 && (
                <div className="mb-4 p-3.5 bg-indigo-50 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-800 rounded-2xl flex flex-wrap items-center justify-between gap-3 text-xs">
                  <span className="text-indigo-900 dark:text-indigo-200 font-semibold">
                    Match Finished! {currentRoom.waitingPlayers?.length} player(s) waiting in the queue for the next match.
                  </span>
                  <button
                    type="button"
                    onClick={() => setIsHostPanelOpen(true)}
                    className="px-3.5 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold shadow-xs whitespace-nowrap"
                  >
                    Pick Next Players
                  </button>
                </div>
              )}

            {currentRoom &&
              waiting &&
              !gameStarted &&
              !isRoomMatchStarted(currentRoom) &&
              !currentRoom.isOpenGroup &&
              currentRoom.status === 'waiting' && (
              <div className="mb-4 p-4 bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800 rounded-2xl flex flex-wrap items-center justify-between gap-3 text-xs">
                <div className="flex items-center gap-2.5 text-blue-900 dark:text-blue-200">
                  <Loader2 className="w-4 h-4 animate-spin text-blue-600 shrink-0" />
                  <span>
                    <span className="font-bold">
                      Room #{currentRoom.roomCode.length > 8 ? currentRoom.roomCode.slice(0, 6).toUpperCase() : currentRoom.roomCode}
                    </span>{' '}
                    · Waiting for opponent to join...
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setIsLobbyOpen(true)}
                    className="px-3 py-1.5 rounded-xl bg-white dark:bg-slate-800 border border-blue-300 dark:border-blue-700 font-bold text-blue-800 dark:text-blue-200"
                  >
                    Room Lobby
                  </button>
                </div>
              </div>
            )}

            {currentRoom &&
              !currentRoom.isOpenGroup &&
              (gameStarted || isRoomMatchStarted(currentRoom)) && (() => {
                const p1Name =
                  currentRoom.player1Name || currentRoom.players[0]?.name || 'Player 1';
                const p2Name =
                  currentRoom.player2Name || currentRoom.players[1]?.name || 'Opponent';
                const bannerTurnId =
                  currentRoom.currentTurn ||
                  currentRoom.currentTurnUserId ||
                  currentRoom.hostId ||
                  currentRoom.players[0]?.id ||
                  '';
                const isMyBannerTurn = Boolean(
                  bannerTurnId && isSameUserId(activePlayer.id, bannerTurnId)
                );
                const matchedTurnPlayer = currentRoom.players.find((p) =>
                  isSameUserId(p.id, bannerTurnId)
                );
                const turnOwnerFirstName = (
                  matchedTurnPlayer?.name ||
                  (isSameUserId(
                    bannerTurnId,
                    currentRoom.hostId || currentRoom.players[0]?.id || currentRoom.player1Id
                  )
                    ? p1Name
                    : p2Name)
                ).split(' ')[0];

                return (
                  <div className="mb-4 p-3 bg-emerald-50/90 dark:bg-emerald-950/35 border border-emerald-200 dark:border-emerald-800 rounded-2xl flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2 font-bold text-emerald-900 dark:text-emerald-200">
                      <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                      <span>
                        Room #{currentRoom.roomCode.length > 8 ? currentRoom.roomCode.slice(0, 6).toUpperCase() : currentRoom.roomCode} · Live Match
                      </span>
                    </div>
                    {selectedGame === 'tank_battle' && (
                      <span
                        className={`px-2.5 py-1 rounded-xl text-[11px] font-extrabold inline-flex items-center gap-1.5 border ${
                          tankLiveSyncStatus.activeTanks >= tankLiveSyncStatus.expectedTanks
                            ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-400/50'
                            : 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-400/50'
                        }`}
                      >
                        <Wifi className="w-3 h-3" />
                        <span>
                          Live Sync: {tankLiveSyncStatus.activeTanks}/{tankLiveSyncStatus.expectedTanks} Tanks Active (v3)
                        </span>
                      </span>
                    )}
                    {selectedGame !== 'quiz' && selectedGame !== 'tank_battle' && currentRoom.status !== 'finished' && (
                      <span
                        className={`px-3 py-1 rounded-xl text-[11px] font-extrabold transition-colors inline-flex items-center gap-1.5 ${
                          isMyBannerTurn
                            ? 'bg-emerald-500 text-white shadow-sm'
                            : 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-300/60 dark:border-amber-800'
                        }`}
                      >
                        <span>{isMyBannerTurn ? 'Your Turn' : `${turnOwnerFirstName}'s Turn`}</span>
                        {isHumanTurnTimerActive && typeof turnSecondsLeft === 'number' && (
                          <span className="inline-flex items-center gap-0.5 font-mono px-1.5 py-0.5 rounded bg-black/15 text-[10px]">
                            <Timer className="w-2.5 h-2.5" />
                            {turnSecondsLeft}s
                          </span>
                        )}
                      </span>
                    )}
                    <div className="flex items-center gap-2 text-slate-700 dark:text-slate-200 font-semibold">
                      <span className="px-2 py-0.5 rounded-lg bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700">
                        P1: {p1Name}
                      </span>
                      <span className="text-slate-400 font-black">VS</span>
                      <span className="px-2 py-0.5 rounded-lg bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700">
                        P2: {p2Name}
                      </span>
                    </div>
                  </div>
                );
              })()}

            {!(
              currentRoom &&
              !currentRoom.isOpenGroup &&
              gameMode !== 'ai' &&
              waiting &&
              !gameStarted &&
              !isRoomMatchStarted(currentRoom)
            ) ? (
              <>
            {/* ----------------------------------------------------------- */}
            {/* GAME 1: TIC TAC TOE (Strict Firestore Single Source of Truth) */}
            {/* ----------------------------------------------------------- */}
            {selectedGame === 'tictactoe' && (
              <TicTacToeGame
                roomId={currentRoom?.roomCode}
                gameMode={gameMode}
                aiDifficulty={aiDifficulty}
                localPlayerId={activePlayer.id}
                turnSecondsLeft={isHumanTurnTimerActive ? turnSecondsLeft : null}
                isWaitingSpectator={Boolean(currentRoom && isWaitingSpectator)}
                onWaitingSpectatorBlocked={() =>
                  showRewardToast(
                    'You are in the Waiting Seat — chat, react, or join Voice while waiting!'
                  )
                }
                onOpenModeSelect={() => setIsModeSelectOpen(true)}
                onAwardMatch={handleTicTacToeAward}
              />
            )}

            {/* ----------------------------------------------------------- */}
            {/* GAME 2: LUDO (Classic 15x15 Interactive Board) */}
            {/* ----------------------------------------------------------- */}
            {selectedGame === 'ludo' && (
              <div className="max-w-xl mx-auto flex flex-col items-center space-y-3 sm:space-y-4">
                <div className="flex items-center justify-between w-full px-1">
                  <span className="text-xs font-bold text-slate-700 dark:text-slate-200 flex flex-wrap items-center gap-1.5">
                    <span>Turn:</span>
                    <span className={LUDO_COLORS[ludoTurn].text}>
                      {currentRoom
                        ? currentRoom.players.length <= 2
                          ? (ludoTurn === 0
                              ? currentRoom.players[0]?.name
                              : currentRoom.players[1]?.name) || LUDO_COLORS[ludoTurn].name
                          : currentRoom.players[ludoTurn]?.name || LUDO_COLORS[ludoTurn].name
                        : LUDO_COLORS[ludoTurn].name}
                    </span>
                    {gameMode !== 'ai' && currentRoom && (() => {
                      const turnPlayerName = (
                        (currentRoom.players.length <= 2
                          ? ludoTurn === 0
                            ? currentRoom.players[0]?.name
                            : currentRoom.players[1]?.name
                          : currentRoom.players[ludoTurn]?.name) || LUDO_COLORS[ludoTurn].name
                      ).split(' ')[0];
                      const isMyTurn = ludoTurn === myLudoSeat;
                      return (
                        <span
                          className={`ml-1 px-2 py-0.5 rounded-lg text-[11px] font-extrabold inline-flex items-center gap-1 ${
                            isMyTurn
                              ? 'bg-emerald-500 text-white'
                              : 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300'
                          }`}
                        >
                          <span>{isMyTurn ? 'Your Turn' : `${turnPlayerName}'s Turn`}</span>
                          {isHumanTurnTimerActive && typeof turnSecondsLeft === 'number' && (
                            <span className="inline-flex items-center gap-0.5 font-mono px-1 rounded bg-black/15 text-[10px]">
                              <Timer className="w-2.5 h-2.5" />
                              {turnSecondsLeft}s
                            </span>
                          )}
                        </span>
                      );
                    })()}
                  </span>
                  <button
                    type="button"
                    onClick={() => resetLudo(true)}
                    className="text-xs font-semibold px-3 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:text-blue-600 flex items-center gap-1"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>New Match</span>
                  </button>
                </div>

                {/* 4 Player Score Chips */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 w-full">
                  {LUDO_COLORS.map((c, idx) => {
                    const isInactive = ludoInactiveSeats.includes(idx);
                    const isCurrent = !isInactive && ludoTurn === idx && ludoPhase !== 'finished';
                    const homeCount = ludoTokens[idx].filter((p) => p === 56).length;
                    const roomPlayer = currentRoom
                      ? currentRoom.players.length <= 2
                        ? idx === 0
                          ? currentRoom.players[0]
                          : idx === 2
                          ? currentRoom.players[1]
                          : undefined
                        : currentRoom.players[idx]
                      : undefined;
                    const seatLabel = isInactive
                      ? `${c.name} (Empty)`
                      : roomPlayer
                      ? `${roomPlayer.name.split(' ')[0]} (${c.name})`
                      : idx === 0
                      ? 'You (Red)'
                      : gameMode === 'ai'
                      ? `${c.name} AI`
                      : c.name;

                    return (
                      <div
                        key={c.name}
                        className={`p-2 rounded-2xl text-center border transition-all ${
                          isInactive
                            ? 'opacity-45 bg-slate-50 dark:bg-slate-900/30 border-slate-100 dark:border-slate-800/60 text-slate-400'
                            : isCurrent
                            ? `border-current ${c.text} font-bold ring-2 ring-current/25 bg-slate-50 dark:bg-slate-800`
                            : 'bg-slate-50 dark:bg-slate-800/40 border-slate-100 dark:border-slate-800 text-slate-500'
                        }`}
                      >
                        <p className="text-[11px] font-bold truncate">{seatLabel}</p>
                        <p className="text-[10px] font-mono mt-0.5">
                          {isInactive ? 'Inactive' : `${homeCount}/4 Home`}
                        </p>
                      </div>
                    );
                  })}
                </div>

                <LudoBoard
                  tokens={ludoTokens}
                  currentTurn={ludoTurn}
                  legalTokenIndices={ludoLegalTokens}
                  awaitingTokenChoice={
                    ludoPhase === 'select' &&
                    (gameMode === 'ai'
                      ? ludoTurn === 0
                      : !currentRoom ||
                        (ludoTurn === myLudoSeat &&
                          isAuthorizedTurnActor(getPlayerIdForLudoSeat(ludoTurn))))
                  }
                  inactiveSeats={ludoInactiveSeats}
                  onSelectToken={(tIdx) => executeLudoTokenMove(ludoTurn, tIdx, ludoDice)}
                />

                {/* Dice & Token Selector Bar */}
                {ludoPhase === 'finished' ? (
                  <div className="w-full p-4 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 rounded-2xl flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2 text-xs font-bold text-emerald-700 dark:text-emerald-300">
                      <Trophy className="w-5 h-5 text-amber-500 shrink-0" />
                      <span>
                        {LUDO_COLORS[ludoWinner ?? 0].name} won the Ludo match!
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => resetLudo(true)}
                      className="px-4 py-2 bg-blue-600 text-white rounded-xl text-xs font-bold shrink-0"
                    >
                      Play Again
                    </button>
                  </div>
                ) : (
                  <div className="w-full space-y-3">
                    {ludoPhase === 'select' && (
                      <div className="w-full p-3 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 rounded-2xl space-y-2 text-center">
                        <p className="text-xs font-bold text-amber-800 dark:text-amber-300">
                          {gameMode !== 'ai' &&
                          currentRoom &&
                          (!isAuthorizedTurnActor(getPlayerIdForLudoSeat(ludoTurn)) ||
                            ludoTurn !== myLudoSeat)
                            ? `${LUDO_COLORS[ludoTurn].name} rolled ${ludoDice} — waiting for them to move a token...`
                            : `Rolled ${ludoDice}! Choose which token to move:`}
                        </p>
                        <div className="flex flex-wrap justify-center gap-2">
                          {ludoLegalTokens.map((tIdx) => (
                            <button
                              key={tIdx}
                              type="button"
                              disabled={
                                gameMode !== 'ai' &&
                                Boolean(currentRoom) &&
                                (ludoTurn !== myLudoSeat ||
                                  !isAuthorizedTurnActor(getPlayerIdForLudoSeat(ludoTurn)))
                              }
                              onClick={() => executeLudoTokenMove(ludoTurn, tIdx, ludoDice)}
                              className="px-3.5 py-2 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white rounded-xl text-xs font-bold shadow-sm min-h-[40px]"
                            >
                              Move #{tIdx + 1} (
                              {ludoTokens[ludoTurn][tIdx] === -1
                                ? 'Yard → Start'
                                : `Step ${ludoTokens[ludoTurn][tIdx]}`}
                              )
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                    <div className="flex flex-wrap items-center justify-center gap-3 sm:gap-4">
                      <button
                        type="button"
                        onClick={rollLudoDice}
                        disabled={
                          ludoRolling ||
                          ludoPhase === 'select' ||
                          (gameMode === 'ai'
                            ? ludoTurn !== 0
                            : Boolean(currentRoom) &&
                              (ludoTurn !== myLudoSeat ||
                                !isAuthorizedTurnActor(getPlayerIdForLudoSeat(ludoTurn))))
                        }
                        className="w-14 h-14 sm:w-16 sm:h-16 bg-white dark:bg-slate-900 border-2 border-blue-500 rounded-2xl shadow-lg flex items-center justify-center text-2xl sm:text-3xl font-black text-blue-600 hover:scale-105 active:scale-95 disabled:opacity-50 transition-all"
                      >
                        {ludoDice}
                      </button>
                      <button
                        type="button"
                        onClick={rollLudoDice}
                        disabled={
                          ludoRolling ||
                          ludoPhase === 'select' ||
                          (gameMode === 'ai'
                            ? ludoTurn !== 0
                            : Boolean(currentRoom) &&
                              (ludoTurn !== myLudoSeat ||
                                !isAuthorizedTurnActor(getPlayerIdForLudoSeat(ludoTurn))))
                        }
                        className="px-5 py-3 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white rounded-2xl text-xs font-bold shadow-md transition-colors min-h-[44px]"
                      >
                        {ludoRolling
                          ? 'Rolling Dice...'
                          : gameMode === 'ai' && !currentRoom && ludoTurn !== 0
                          ? `${LUDO_COLORS[ludoTurn].name} AI Playing...`
                          : currentRoom &&
                            !currentRoom.isOpenGroup &&
                            !currentRoom.guest &&
                            !currentRoom.player2Id &&
                            currentRoom.players.length < 2
                          ? 'Waiting for Friend to Join...'
                          : currentRoom &&
                            (ludoTurn !== myLudoSeat ||
                              !isAuthorizedTurnActor(getPlayerIdForLudoSeat(ludoTurn)))
                          ? `Waiting for ${
                              (currentRoom.players.length <= 2
                                ? ludoTurn === 0
                                  ? currentRoom.players[0]?.name
                                  : currentRoom.players[1]?.name
                                : currentRoom.players[ludoTurn]?.name) || LUDO_COLORS[ludoTurn].name
                            }'s turn...`
                          : ludoPhase === 'select'
                          ? 'Select Token Above...'
                          : `Roll Dice 🎲`}
                      </button>
                    </div>
                  </div>
                )}

                <div className="w-full p-3 bg-slate-50 dark:bg-slate-800/50 rounded-xl text-xs text-slate-500 space-y-1">
                  {ludoLog.map((log, i) => (
                    <p key={i} className="text-[11px] font-mono">
                      {log}
                    </p>
                  ))}
                </div>
              </div>
            )}

            {/* ----------------------------------------------------------- */}
            {/* GAME 3: QUIZ BATTLE (70% CS / 30% General Trivia AI Bot) */}
            {/* ----------------------------------------------------------- */}
            {selectedGame === 'quiz' && (
              <div className="max-w-md mx-auto">
                {/* Quiz Mix & AI Fresh Generator Bar */}
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-2xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200/70 dark:border-slate-700/70 text-[11px]">
                  <div className="flex items-center gap-2 font-semibold text-slate-600 dark:text-slate-300">
                    <Sparkles className="w-3.5 h-3.5 text-indigo-500" />
                    <span>
                      Mix: {quizQuestions.filter((q) => q.domain === 'cs').length} CS (70%) ·{' '}
                      {quizQuestions.filter((q) => q.domain === 'general').length} General (30%)
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void loadAiQuizQuestions(aiDifficulty)}
                    disabled={quizLoadingAi}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white font-bold text-[10px] transition-colors"
                  >
                    {quizLoadingAi ? (
                      <>
                        <Loader2 className="w-3 h-3 animate-spin" />
                        <span>Generating...</span>
                      </>
                    ) : (
                      <>
                        <Sparkles className="w-3 h-3" />
                        <span>{quizSource === 'ai' ? 'New AI Quiz' : 'Generate AI Quiz'}</span>
                      </>
                    )}
                  </button>
                </div>

                {!quizFinished ? (
                  <div className="space-y-4">
                    <div className="flex items-center justify-between text-xs font-bold">
                      <span className="text-blue-600 font-mono">
                        Q {quizIndex + 1}/{quizQuestions.length}
                      </span>
                      <div
                        className={`flex items-center gap-1 font-mono px-2.5 py-1 rounded-lg ${
                          quizTimer <= 5
                            ? 'bg-red-100 text-red-600 animate-pulse'
                            : 'bg-amber-50 dark:bg-amber-950/40 text-amber-600'
                        }`}
                      >
                        <Timer className="w-3.5 h-3.5" />
                        <span>{quizTimer}s</span>
                      </div>
                      <div className="font-mono text-right">
                        <span className="text-emerald-600">You: {quizScore}</span>
                        {gameMode === 'ai' ? (
                          <span className="text-purple-500 ml-2">AI: {quizAiScore}</span>
                        ) : currentRoom ? (
                          currentRoom.players
                            .filter((p) => !isSameUserId(p.id, activePlayer.id))
                            .map((opp) => (
                              <span key={opp.id} className="text-purple-500 ml-2">
                                {opp.name.split(' ')[0]}: {quizMultiplayerScores[opp.id] ?? 0}
                              </span>
                            ))
                        ) : null}
                      </div>
                    </div>

                    <div className="p-4 bg-slate-50 dark:bg-slate-800/60 rounded-2xl border border-slate-100 dark:border-slate-800">
                      <div className="flex items-center justify-between gap-2 mb-1.5">
                        <span className="text-[10px] font-bold uppercase text-blue-600 dark:text-blue-400">
                          {quizQuestions[quizIndex].category}
                        </span>
                        <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                          {quizQuestions[quizIndex].domain === 'cs' ? 'Computer Science' : 'General Trivia'}
                        </span>
                      </div>
                      <h4 className="text-sm font-bold text-slate-900 dark:text-white leading-snug">
                        {quizQuestions[quizIndex].q}
                      </h4>
                    </div>

                    <div className="space-y-2">
                      {quizQuestions[quizIndex].options.map((opt, idx) => {
                        const isSelected = selectedOption === idx;
                        const isCorrect = idx === quizQuestions[quizIndex].answer;
                        let btnStyle =
                          'bg-white dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 hover:border-blue-400';
                        if (selectedOption !== null) {
                          if (isCorrect) {
                            btnStyle =
                              'bg-emerald-50 dark:bg-emerald-950/60 border-emerald-500 text-emerald-700 dark:text-emerald-300 font-bold';
                          } else if (isSelected) {
                            btnStyle =
                              'bg-red-50 dark:bg-red-950/60 border-red-500 text-red-600 font-bold';
                          }
                        }

                        return (
                          <button
                            key={idx}
                            type="button"
                            onClick={() => selectedOption === null && handleQuizNext(idx)}
                            disabled={selectedOption !== null || Boolean(currentRoom && isWaitingSpectator)}
                            className={`w-full p-3.5 text-left text-xs rounded-xl border transition-all flex items-center justify-between min-h-[44px] ${btnStyle}`}
                          >
                            <span>{opt}</span>
                            <ChevronRight className="w-3.5 h-3.5 opacity-40" />
                          </button>
                        );
                      })}
                    </div>

                    {currentRoom &&
                      gameMode !== 'ai' &&
                      selectedOption !== null &&
                      currentRoom.players.some(
                        (p) => !isSameUserId(p.id, activePlayer.id) && quizAnswersByQ[quizIndex]?.[p.id] === undefined
                      ) && (
                        <div className="p-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-[11px] font-semibold text-amber-800 dark:text-amber-200 text-center">
                          Waiting for opponent to answer Question {quizIndex + 1}...
                        </div>
                      )}

                    {selectedOption !== null && quizQuestions[quizIndex].explanation && (
                      <div className="p-3 rounded-xl bg-indigo-50/70 dark:bg-indigo-950/30 border border-indigo-200/70 dark:border-indigo-900/50 text-[11px] text-indigo-900 dark:text-indigo-200">
                        {quizQuestions[quizIndex].explanation}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="p-6 text-center space-y-4 bg-slate-50 dark:bg-slate-800/40 rounded-2xl border border-slate-200/70 dark:border-slate-700">
                    <Trophy className="w-12 h-12 text-amber-500 mx-auto" />
                    <h4 className="text-base font-bold text-slate-900 dark:text-white">
                      {gameMode === 'ai'
                        ? quizScore >= quizAiScore
                          ? 'Victory over Quiz AI Bot!'
                          : 'AI Bot edged ahead this round!'
                        : 'Quiz Battle Complete!'}
                    </h4>
                    <div className="flex flex-wrap items-center justify-center gap-6 font-mono">
                      <div>
                        <p className="text-[11px] text-slate-400">Your Score</p>
                        <p className="text-2xl font-black text-blue-600 tabular-nums">{quizScore}</p>
                      </div>
                      {gameMode === 'ai' ? (
                        <div>
                          <p className="text-[11px] text-slate-400">AI Score</p>
                          <p className="text-2xl font-black text-purple-600 tabular-nums">
                            {quizAiScore}
                          </p>
                        </div>
                      ) : currentRoom ? (
                        currentRoom.players
                          .filter((p) => !isSameUserId(p.id, activePlayer.id))
                          .map((opp) => (
                            <div key={opp.id}>
                              <p className="text-[11px] text-slate-400">{opp.name.split(' ')[0]} Score</p>
                              <p className="text-2xl font-black text-purple-600 tabular-nums">
                                {quizMultiplayerScores[opp.id] ?? 0}
                              </p>
                            </div>
                          ))
                      ) : null}
                    </div>
                    <button
                      type="button"
                      onClick={() => resetQuiz(true)}
                      className="px-5 py-2.5 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-bold shadow-md transition-colors"
                    >
                      Play Rematch Quiz Round
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* ----------------------------------------------------------- */}
            {/* GAME 4: CHESS (Legal Moves, Highlights, Check/Checkmate) */}
            {/* ----------------------------------------------------------- */}
            {selectedGame === 'chess' && (() => {
              const chessP1Id =
                currentRoom?.hostId || currentRoom?.players[0]?.id || currentRoom?.player1Id || undefined;
              const chessP2Id =
                currentRoom?.guestId || currentRoom?.players[1]?.id || currentRoom?.player2Id || undefined;
              const myChessColor: 'white' | 'black' =
                currentRoom && !isSameUserId(chessP1Id, activePlayer.id) ? 'black' : 'white';
              const isMyChessTurn =
                chessStatus !== 'checkmate' &&
                chessStatus !== 'stalemate' &&
                !chessAiThinking &&
                (gameMode === 'ai'
                  ? chessTurn === 'white'
                  : !currentRoom ||
                    (myChessColor === chessTurn &&
                      isAuthorizedTurnActor(chessTurn === 'white' ? chessP1Id : chessP2Id)));

              return (
              <div className="max-w-md mx-auto flex flex-col items-center">
                <div className="flex items-center justify-between w-full mb-3 text-xs font-bold px-2">
                  <span
                    className={
                      chessTurn === 'white' && !chessWinner
                        ? 'text-blue-600 dark:text-blue-400'
                        : 'text-slate-400'
                    }
                  >
                    {currentRoom
                      ? `${currentRoom.host?.name || currentRoom.players[0]?.name || 'White'} (♔)`
                      : 'White (♔)'}{' '}
                    {chessTurn === 'white' && chessStatus === 'check' ? '· IN CHECK!' : ''}
                  </span>
                  <button
                    type="button"
                    onClick={() => resetChess(true)}
                    className="text-xs text-slate-600 dark:text-slate-300 hover:text-blue-600 flex items-center gap-1 font-semibold px-2.5 py-1 rounded-xl bg-slate-100 dark:bg-slate-800"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Reset</span>
                  </button>
                  <span
                    className={
                      chessTurn === 'black' && !chessWinner
                        ? 'text-purple-600 dark:text-purple-400'
                        : 'text-slate-400'
                    }
                  >
                    {chessAiThinking && !currentRoom
                      ? 'AI Thinking...'
                      : `${
                          currentRoom
                            ? currentRoom.guest?.name || currentRoom.players[1]?.name || 'Waiting...'
                            : gameMode === 'ai'
                            ? 'AI Bot'
                            : 'Black'
                        } (♚)${chessTurn === 'black' && chessStatus === 'check' ? ' · CHECK!' : ''}`}
                  </span>
                </div>

                {gameMode !== 'ai' && currentRoom && !chessWinner && (
                  <span
                    className={`mb-2 px-3 py-1 rounded-xl text-[11px] font-extrabold inline-flex items-center gap-1.5 ${
                      isMyChessTurn
                        ? 'bg-emerald-500 text-white shadow-sm'
                        : 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-300/60 dark:border-amber-800'
                    }`}
                  >
                    <span>
                      {isMyChessTurn
                        ? `Your Turn (${myChessColor === 'white' ? 'White ♔' : 'Black ♚'})`
                        : `${(
                            (chessTurn === 'white'
                              ? currentRoom.players[0]?.name
                              : currentRoom.players[1]?.name) || (chessTurn === 'white' ? 'White' : 'Black')
                          ).split(' ')[0]}'s Turn`}
                    </span>
                    {isHumanTurnTimerActive && typeof turnSecondsLeft === 'number' && (
                      <span className="inline-flex items-center gap-0.5 font-mono px-1.5 py-0.5 rounded bg-black/15 text-[10px]">
                        <Timer className="w-2.5 h-2.5" />
                        {turnSecondsLeft}s
                      </span>
                    )}
                  </span>
                )}

                {chessStatus === 'check' && !chessWinner && (
                  <div className="mb-2 px-3 py-1 rounded-xl bg-red-100 dark:bg-red-950/60 text-red-700 dark:text-red-300 text-xs font-bold">
                    Check! Defend your King.
                  </div>
                )}

                <div className="grid grid-cols-8 border-2 border-slate-700 rounded-2xl overflow-hidden shadow-lg w-full aspect-square max-w-[min(380px,calc(100vw-2.25rem),52dvh)] touch-manipulation select-none">
                  {chessBoard.map((row, r) =>
                    row.map((cell, c) => {
                      const isLight = (r + c) % 2 === 0;
                      const isSelected =
                        selectedSquare && selectedSquare[0] === r && selectedSquare[1] === c;
                      const isLastMoveSq =
                        chessLastMove &&
                        ((chessLastMove.from[0] === r && chessLastMove.from[1] === c) ||
                          (chessLastMove.to[0] === r && chessLastMove.to[1] === c));
                      const legalTarget = validChessMoves.find(
                        (m) => m.to[0] === r && m.to[1] === c
                      );
                      const isLegalEmpty = Boolean(legalTarget && !cell);
                      const isLegalCapture = Boolean(legalTarget && cell);

                      return (
                        <button
                          key={`${r}-${c}`}
                          type="button"
                          disabled={!isMyChessTurn}
                          onClick={() => handleChessSquareClick(r, c)}
                          className={`relative w-full h-full flex items-center justify-center text-xl sm:text-2xl transition-colors select-none disabled:cursor-not-allowed ${
                            isSelected
                              ? 'bg-amber-300 ring-2 ring-inset ring-amber-600'
                              : isLegalCapture
                              ? 'bg-red-400/75 dark:bg-red-700/70 ring-2 ring-inset ring-red-600'
                              : isLastMoveSq
                              ? 'bg-sky-200/90 dark:bg-sky-800/70 ring-1 ring-inset ring-sky-500/60'
                              : isLight
                              ? 'bg-amber-100 dark:bg-slate-600'
                              : 'bg-amber-800/85 dark:bg-slate-800 text-white'
                          }`}
                        >
                          {isLegalEmpty && (
                            <span className="w-3 h-3 rounded-full bg-emerald-500/80 ring-2 ring-white/70" />
                          )}
                          {cell && <span className="relative z-10 leading-none">{cell}</span>}
                        </button>
                      );
                    })
                  )}
                </div>

                {(chessCapturedPieces.white.length > 0 || chessCapturedPieces.black.length > 0) && (
                  <div className="w-full mt-2.5 px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800/40 border border-slate-200/70 dark:border-slate-700/70 flex items-center justify-between gap-2 text-xs">
                    <span className="truncate">
                      <span className="text-[10px] font-bold text-slate-400 mr-1">White took:</span>
                      {chessCapturedPieces.white.join(' ') || '—'}
                    </span>
                    <span className="truncate">
                      <span className="text-[10px] font-bold text-slate-400 mr-1">Black took:</span>
                      {chessCapturedPieces.black.join(' ') || '—'}
                    </span>
                  </div>
                )}

                {chessWinner && (
                  <div className="mt-3 w-full p-3.5 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 rounded-2xl flex items-center justify-between gap-2 text-xs font-bold text-emerald-700 dark:text-emerald-300">
                    <span className="flex items-center gap-2">
                      <Crown className="w-4 h-4 text-amber-500 shrink-0" />
                      {chessWinner === 'draw'
                        ? 'Stalemate Draw! +20 JIT Points'
                        : `${chessWinner === 'white' ? 'White' : 'Black'} wins by Checkmate!`}
                    </span>
                    <button
                      type="button"
                      onClick={() => resetChess(true)}
                      className="px-3 py-1.5 bg-blue-600 text-white rounded-xl text-xs font-bold"
                    >
                      Rematch
                    </button>
                  </div>
                )}

                <div className="w-full mt-3 p-3 bg-slate-50 dark:bg-slate-800/50 rounded-xl text-xs space-y-1">
                  <p className="font-semibold text-slate-700 dark:text-slate-300 text-[11px] uppercase tracking-wider">
                    Move History:
                  </p>
                  {chessMoveLog.map((log, i) => (
                    <p key={i} className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                      {log}
                    </p>
                  ))}
                </div>
              </div>
              );
            })()}

            {/* ----------------------------------------------------------- */}
            {/* GAME 5: SNAKE & LADDER (True Boustrophedon + SVG Snk/Ladder) */}
            {/* ----------------------------------------------------------- */}
            {selectedGame === 'snake_ladder' && (() => {
              const slP1Id =
                currentRoom?.hostId || currentRoom?.players[0]?.id || currentRoom?.player1Id || undefined;
              const slP2Id =
                currentRoom?.guestId || currentRoom?.players[1]?.id || currentRoom?.player2Id || undefined;
              const isMySlTurn =
                !slFinished &&
                (gameMode === 'ai'
                  ? slTurn === 'p1'
                  : !currentRoom ||
                    isAuthorizedTurnActor(slTurn === 'p1' ? slP1Id : slP2Id));
              const slTurnOwnerName = (
                (slTurn === 'p1'
                  ? currentRoom?.players[0]?.name || 'Player 1'
                  : currentRoom?.players[1]?.name || 'Player 2')
              ).split(' ')[0];

              return (
              <div className="max-w-md mx-auto flex flex-col items-center">
                <div className="w-full mb-2 flex items-center justify-between text-xs font-bold px-1">
                  <span className={slTurn === 'p1' ? 'text-blue-600' : 'text-slate-400'}>
                    {currentRoom && gameMode !== 'ai'
                      ? isSameUserId(slP1Id, activePlayer.id)
                        ? 'You'
                        : currentRoom.players[0]?.name?.split(' ')[0] || 'P1'
                      : 'You'}{' '}
                    📍: Sq {slPositions.p1}/100
                  </span>
                  <button
                    type="button"
                    onClick={() => resetSnakeLadder(true)}
                    disabled={Boolean(currentRoom && isWaitingSpectator)}
                    className="text-xs font-semibold px-2.5 py-1 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 disabled:opacity-40 flex items-center gap-1"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Reset</span>
                  </button>
                  <span className={slTurn === 'p2' ? 'text-amber-500' : 'text-slate-400'}>
                    {gameMode === 'ai'
                      ? 'AI'
                      : currentRoom && isSameUserId(slP2Id, activePlayer.id)
                      ? 'You'
                      : currentRoom?.players[1]?.name?.split(' ')[0] || 'P2'}{' '}
                    ⭐: Sq {slPositions.p2}/100
                  </span>
                </div>

                {gameMode !== 'ai' && currentRoom && !slFinished && (
                  <span
                    className={`mb-2 px-3 py-1 rounded-xl text-[11px] font-extrabold inline-flex items-center gap-1.5 ${
                      isMySlTurn
                        ? 'bg-emerald-500 text-white shadow-sm'
                        : 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-300/60 dark:border-amber-800'
                    }`}
                  >
                    <span>{isMySlTurn ? 'Your Turn' : `${slTurnOwnerName}'s Turn`}</span>
                    {isHumanTurnTimerActive && typeof turnSecondsLeft === 'number' && (
                      <span className="inline-flex items-center gap-0.5 font-mono px-1.5 py-0.5 rounded bg-black/15 text-[10px]">
                        <Timer className="w-2.5 h-2.5" />
                        {turnSecondsLeft}s
                      </span>
                    )}
                  </span>
                )}

                {/* 10x10 Boustrophedon Board with SVG Ladder & Snake overlay */}
                <div className="relative w-full aspect-square max-w-[min(380px,calc(100vw-2.25rem),52dvh)] p-1.5 bg-slate-200 dark:bg-slate-800 rounded-2xl border-2 border-slate-300 dark:border-slate-700 select-none touch-manipulation">
                  <div className="grid grid-cols-10 grid-rows-10 gap-[2px] w-full h-full">
                    {boustrophedonSquares.map((squareNum) => {
                      const p1Here = slPositions.p1 === squareNum;
                      const p2Here = slPositions.p2 === squareNum;
                      const isSnakeHead = Boolean(SL_SNAKES[squareNum]);
                      const isLadderBase = Boolean(SL_LADDERS[squareNum]);

                      return (
                        <div
                          key={squareNum}
                          className={`rounded-md flex flex-col items-center justify-center text-[9px] font-mono font-bold relative overflow-hidden ${
                            squareNum === 100
                              ? 'bg-amber-300 text-slate-900'
                              : isLadderBase
                              ? 'bg-emerald-100 dark:bg-emerald-900/60 text-emerald-700 dark:text-emerald-300'
                              : isSnakeHead
                              ? 'bg-red-100 dark:bg-red-900/60 text-red-700 dark:text-red-300'
                              : 'bg-white dark:bg-slate-900 text-slate-500 dark:text-slate-400'
                          }`}
                        >
                          <span className="leading-none">{squareNum}</span>
                          {(p1Here || p2Here) && (
                            <div className="absolute inset-0 flex items-center justify-center gap-0.5 bg-black/15 z-20">
                              {p1Here && <span className="text-xs leading-none">📍</span>}
                              {p2Here && <span className="text-xs leading-none">⭐</span>}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  {/* SVG Overlay connecting exact cell centers */}
                  <svg
                    viewBox="0 0 100 100"
                    className="absolute inset-1.5 w-[calc(100%-0.75rem)] h-[calc(100%-0.75rem)] pointer-events-none z-10"
                    aria-hidden="true"
                  >
                    {Object.entries(SL_LADDERS).map(([fromStr, toNum]) => {
                      const a = getSlCenterPct(Number(fromStr));
                      const b = getSlCenterPct(toNum);
                      return (
                        <g key={`lad-${fromStr}`} opacity="0.72">
                          <line
                            x1={a.x - 1.2}
                            y1={a.y}
                            x2={b.x - 1.2}
                            y2={b.y}
                            stroke="#10B981"
                            strokeWidth="1.4"
                            strokeLinecap="round"
                          />
                          <line
                            x1={a.x + 1.2}
                            y1={a.y}
                            x2={b.x + 1.2}
                            y2={b.y}
                            stroke="#10B981"
                            strokeWidth="1.4"
                            strokeLinecap="round"
                          />
                        </g>
                      );
                    })}
                    {Object.entries(SL_SNAKES).map(([fromStr, toNum]) => {
                      const a = getSlCenterPct(Number(fromStr));
                      const b = getSlCenterPct(toNum);
                      const cx = (a.x + b.x) / 2 + 8;
                      const cy = (a.y + b.y) / 2;
                      return (
                        <g key={`snk-${fromStr}`} opacity="0.75">
                          <path
                            d={`M ${a.x} ${a.y} Q ${cx} ${cy} ${b.x} ${b.y}`}
                            fill="none"
                            stroke="#EF4444"
                            strokeWidth="1.8"
                            strokeDasharray="2 1.2"
                            strokeLinecap="round"
                          />
                          <circle cx={a.x} cy={a.y} r="1.8" fill="#DC2626" />
                        </g>
                      );
                    })}
                  </svg>
                </div>

                <div className="flex items-center gap-4 mt-4">
                  <button
                    type="button"
                    onClick={() => executeSnakeLadderRoll(slTurn, slPositions)}
                    disabled={slRolling || slFinished || !isMySlTurn}
                    className="w-16 h-16 bg-white dark:bg-slate-900 border-2 border-emerald-500 rounded-2xl shadow-md flex items-center justify-center text-3xl font-black text-emerald-600 hover:scale-105 active:scale-95 disabled:opacity-50 transition-all"
                  >
                    {slDice}
                  </button>
                  <button
                    type="button"
                    onClick={() => executeSnakeLadderRoll(slTurn, slPositions)}
                    disabled={slRolling || slFinished || !isMySlTurn}
                    className="px-6 py-3 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white rounded-2xl text-xs font-bold shadow-md transition-colors min-h-[44px]"
                  >
                    {slFinished
                      ? 'Match Complete'
                      : slRolling
                      ? 'Rolling...'
                      : gameMode === 'ai' && !currentRoom && slTurn === 'p2'
                      ? 'AI Rolling...'
                      : currentRoom &&
                        !currentRoom.isOpenGroup &&
                        !currentRoom.guest &&
                        !currentRoom.guestId &&
                        !currentRoom.player2Id &&
                        currentRoom.players.length < 2
                      ? 'Waiting for Friend to Join...'
                      : currentRoom && !isMySlTurn
                      ? `Waiting for ${slTurnOwnerName}'s turn...`
                      : `Roll for ${
                          currentRoom
                            ? slTurn === 'p1'
                              ? currentRoom.players[0]?.name || 'Player 1 (📍)'
                              : currentRoom.players[1]?.name || 'Player 2 (⭐)'
                            : slTurn === 'p1'
                            ? 'You (📍)'
                            : 'Player 2 (⭐)'
                        } 🎲`}
                  </button>
                </div>

                {slMessage && (
                  <div className="mt-3 w-full p-3 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 rounded-xl text-xs font-semibold text-emerald-800 dark:text-emerald-300 text-center">
                    {slMessage}
                  </div>
                )}
              </div>
              );
            })()}

            {/* ----------------------------------------------------------- */}
            {/* GAME 6: PHYSICS 2D CARROM */}
            {/* ----------------------------------------------------------- */}
            {selectedGame === 'carrom' && (
              <CarromBoard
                gameMode={gameMode}
                aiDifficulty={aiDifficulty}
                currentRoom={currentRoom}
                activePlayerId={activePlayer.id}
                firebaseAuthUid={firebaseAuthUid}
                turnSecondsLeft={isHumanTurnTimerActive ? turnSecondsLeft : null}
                isWaitingSpectator={isWaitingSpectator}
                syncedState={carromSyncedState}
                onSyncMove={(nextState, nextTurnId, status) =>
                  broadcastRoomMove('CARROM_MOVE', nextState, nextTurnId, status, {
                    bypassTurnGuard: Boolean(
                      currentRoomRef.current?.isBotMatch &&
                        typeof nextState?.byPlayerId === 'string' &&
                        !isSameUserId(nextState.byPlayerId, activePlayer.id)
                    ),
                    actorIdOverride:
                      typeof nextState?.byPlayerId === 'string' && nextState.byPlayerId
                        ? nextState.byPlayerId
                        : undefined,
                  })
                }
                onRequestRematch={() => resetCarromState(true)}
                onMatchFinish={(outcome, summary, points) => {
                  triggerGameAward('carrom', {
                    gameId: 'carrom',
                    gameName: 'Carrom',
                    mode: gameMode,
                    outcome,
                    pointsEarned: points,
                    scoreSummary: summary,
                  });
                }}
              />
            )}

            {/* ----------------------------------------------------------- */}
            {/* GAME 7: DAILY & MULTIPLAYER LUCKY SPIN WHEEL */}
            {/* ----------------------------------------------------------- */}
            {selectedGame === 'spin_wheel' && (
              <SpinWheelGame
                userId={activePlayer.id}
                currentPoints={currentUser?.stats.rewardPoints || 0}
                gameMode={gameMode}
                currentRoom={currentRoom}
                activePlayerId={activePlayer.id}
                firebaseAuthUid={firebaseAuthUid}
                turnSecondsLeft={isHumanTurnTimerActive ? turnSecondsLeft : null}
                isWaitingSpectator={isWaitingSpectator}
                syncedState={spinSyncedState}
                onSyncSpin={(nextState, nextTurnId, status, meta) =>
                  broadcastRoomMove('SPIN_MOVE', nextState, nextTurnId, status, meta)
                }
                onRequestRematch={() => resetSpinState(true)}
                onSpinReward={async (pts, label) => {
                  await triggerGameAward(`spin_${Date.now()}`, {
                    gameId: 'spin_wheel',
                    gameName: 'Lucky Spin',
                    mode: currentRoom ? gameMode : 'solo',
                    outcome: 'spin',
                    pointsEarned: pts,
                    scoreSummary: `Won ${label}`,
                  });
                }}
              />
            )}
            {/* ----------------------------------------------------------- */}
            {/* GAME 8: OPEN GROUP TRUTH & DARE */}
            {/* ----------------------------------------------------------- */}
            {selectedGame === 'truth_dare' && (
              <TruthAndDareGame
                players={
                  currentRoom
                    ? currentRoom.players
                    : [
                        {
                          id: activePlayer.id,
                          name: activePlayer.name,
                          avatar: activePlayer.avatar,
                          isHost: true,
                          isReady: true,
                        },
                      ]
                }
                waitingCount={currentRoom?.waitingPlayers?.length || 0}
                currentUserId={activePlayer.id}
                firebaseAuthUid={firebaseAuthUid}
                currentTurnId={currentRoom?.currentTurnUserId || currentRoom?.currentTurn}
                isMultiplayerRoom={Boolean(currentRoom)}
                isOpenGroupRoom={Boolean(currentRoom?.isOpenGroup)}
                mutedVoiceIds={currentRoom?.mutedVoiceIds || []}
                mutedChatIds={currentRoom?.mutedChatIds || []}
                isHost={currentRoom ? isRoomHost : true}
                isSeatedActivePlayer={isSeatedActivePlayer}
                state={truthDareState}
                onUpdateState={(next, status = 'playing') => {
                  setTruthDareState(next);
                  if (currentRoom) {
                    const nextTurnId =
                      next.phase === 'round_complete'
                        ? currentRoom.hostId
                        : next.selectedPlayerId || next.activePlayerId || currentRoom.hostId;
                    broadcastRoomMove('TD_MOVE', next, nextTurnId, status, {
                      bypassTurnGuard: true,
                    });
                  }
                }}
                onRoundAward={(points, summary) => {
                  triggerGameAward(`td_${Date.now()}`, {
                    gameId: 'truth_dare',
                    gameName: 'Truth & Dare',
                    mode: currentRoom ? gameMode : 'solo',
                    outcome: 'win',
                    pointsEarned: points,
                    scoreSummary: summary,
                  });
                }}
                onOpenHostPanel={currentRoom ? () => setIsHostPanelOpen(true) : undefined}
              />
            )}

            {/* ----------------------------------------------------------- */}
            {/* GAME 9: TANK BATTLE 2D — CAPTURE FLAG                       */}
            {/* ----------------------------------------------------------- */}
            {selectedGame === 'tank_battle' && (
              <TankBattleGame
                gameMode={gameMode}
                aiDifficulty={aiDifficulty}
                currentRoom={currentRoom}
                myRole={resolvedRoomRole || 'P1'}
                activePlayerId={activePlayer.id}
                activePlayerPhone={currentUser?.contactNumber}
                activePlayerName={activePlayer.name}
                isWaitingSpectator={isWaitingSpectator}
                syncedState={tankSyncedState}
                onSendDataChannel={voiceChat.sendDataChannelMessage}
                onSubscribeDataChannel={voiceChat.subscribeDataChannel}
                onLiveSyncStatusChange={setTankLiveSyncStatus}
                onFastSync={(slice) => {
                  if (currentRoomRef.current) {
                    multiplayerSocket.sendMove(
                      currentRoomRef.current.roomCode,
                      'TANK_MOVE',
                      slice
                    );
                  }
                }}
                onRequestRematch={() => resetTankBattleState(true)}
                onMatchFinish={(outcome, summary, points) => {
                  triggerGameAward('tank_battle', {
                    gameId: 'tank_battle',
                    gameName: 'Tank Battle 2D',
                    mode: gameMode,
                    outcome,
                    pointsEarned: points,
                    scoreSummary: summary,
                  });
                }}
              />
            )}

              </>
            ) : (
              <div className="py-10 px-4 text-center flex flex-col items-center justify-center gap-3">
                <Loader2 className="w-8 h-8 animate-spin text-blue-600" />
                <p className="text-sm font-bold text-slate-900 dark:text-white">
                  Room #{currentRoom?.roomCode} Ready — Waiting for Player 2
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400 max-w-sm">
                  The live game board will launch automatically the instant your opponent joins.
                </p>
              </div>
            )}

            {/* Instant Floating Emoji Reaction Bar across all active games */}
            {selectedGame !== 'spin_wheel' && (
              <QuickReactionBar onSendReaction={handleSendReaction} />
            )}
          </section>

          {/* Quick Footer Banner to Leaderboard */}
          <div className="p-4 rounded-3xl bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <Trophy className="w-5 h-5 text-amber-500 shrink-0" />
              <div>
                <p className="text-xs font-bold text-slate-900 dark:text-white">
                  Campus Global Leaderboard & Match History
                </p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Every match win and Lucky Spin syncs directly to your Firebase rankings.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setSubView('leaderboard')}
              className="px-4 py-2 bg-slate-900 dark:bg-white text-white dark:text-slate-900 rounded-xl text-xs font-bold hover:opacity-90 transition-opacity"
            >
              Open Rankings
            </button>
          </div>
        </>
      )}

      {/* Floating Animated Reaction Overlay */}
      <FloatingReactionsOverlay reactions={floatingReactions} />

      {/* 4. Game Mode Select Modal */}
      <GameModeSelectModal
        isOpen={isModeSelectOpen}
        onClose={() => setIsModeSelectOpen(false)}
        gameId={selectedGame}
        onCreateFriendRoom={handleCreateFriendRoom}
        onJoinFriendRoom={handleJoinFriendRoom}
        onPlayRandom={handlePlayRandom}
        onCreateOpenGroupRoom={handleCreateOpenGroupRoom}
        onPlayAI={handlePlayAI}
        friendsList={friendsList}
        invitingFriendId={invitingFriendId}
        onInviteFriendAndStart={handleInviteFriendAndStart}
        joinError={joinError}
        isSubmitting={isRoomSubmitting}
      />

      {/* 4b. Auto-Matchmaking Queue Timer Modal */}
      <MatchmakingQueueModal
        isOpen={isMatchmakingOpen && waiting && !gameStarted && !isRoomMatchStarted(currentRoom)}
        gameId={selectedGame}
        roomCode={currentRoom?.roomCode}
        onCancel={handleLeaveRoom}
        onFallbackToAI={handleFallbackToAI}
        onPlayBotNow={handlePlayBotNow}
      />

      {/* 4c. Host Seat Rotation & Voice/Chat Moderation Panel */}
      <HostRoomControlPanel
        isOpen={isHostPanelOpen}
        onClose={() => setIsHostPanelOpen(false)}
        room={currentRoom}
        currentUserId={activePlayer.id}
        onToggleVoiceMute={handleHostToggleVoiceMute}
        onToggleChatMute={handleHostToggleChatMute}
        onKickPlayer={handleKickPlayer}
        onRotatePlayers={handleHostRotatePlayers}
      />

      {/* 5. 4-Digit Room Lobby Modal */}
      <RoomLobbyModal
        isOpen={isLobbyOpen}
        room={currentRoom}
        currentUserId={activePlayer.id}
        friendsList={friendsList}
        onSendDirectInvite={handleSendDirectInviteInLobby}
        onStartGame={handleStartRoomGame}
        onKickPlayer={handleKickPlayer}
        onLeaveRoom={handleLeaveRoom}
        onFallbackToAI={handleFallbackToAI}
        onResetRoomCode={handleResetFriendRoomCode}
        isResettingCode={isRoomSubmitting}
        onClose={() => setIsLobbyOpen(false)}
      />

      {/* 6. Live In-Game Chat Drawer */}
      <InGameChatDrawer
        isOpen={isChatOpen}
        onClose={() => setIsChatOpen(false)}
        messages={chatMessages}
        currentUserId={activePlayer.id}
        onSendMessage={handleSendInGameMessage}
        mutedPlayerIds={mutedPlayerIds}
        onToggleMutePlayer={handleToggleMutePlayer}
        isHost={isRoomHost}
        isHostChatRestricted={isHostMutedMyChat}
        hostMutedChatIds={currentRoom?.mutedChatIds || []}
        hostMutedVoiceIds={currentRoom?.mutedVoiceIds || []}
        onHostToggleChatMute={handleHostToggleChatMute}
        onHostToggleVoiceMute={handleHostToggleVoiceMute}
        participants={allRoomParticipants}
      />

      {/* 7. In-Game Voice & Video Calling Dock */}
      {activeCallType && currentRoom && (
        <InGameCallOverlay
          callType={activeCallType}
          isActive={!!activeCallType && !!currentRoom}
          onEndCall={handleEndCall}
          callerName={
            currentRoom.players.find((p) => !isSameUserId(p.id, activePlayer.id))?.name || 'Opponent'
          }
          callerAvatar={
            currentRoom.players.find((p) => !isSameUserId(p.id, activePlayer.id))?.avatar
          }
        />
      )}

      {/* 8. Rules Modal */}
      {instructionsGame && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/70 animate-in fade-in">
          <div className="w-full max-w-md max-h-[90dvh] overflow-y-auto bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl p-5 sm:p-6 shadow-2xl">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100 dark:border-slate-800 mb-4">
              <div className="flex items-center gap-2.5">
                <GameLogo gameId={instructionsGame} size="sm" />
                <h4 className="text-sm font-bold text-slate-900 dark:text-white uppercase tracking-wider">
                  {APP_CONFIG.games.find((g) => g.id === instructionsGame)?.name} Rules
                </h4>
              </div>
              <button
                type="button"
                onClick={() => setInstructionsGame(null)}
                className="p-2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 rounded-lg"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <ul className="space-y-2 text-xs text-slate-600 dark:text-slate-300 mb-6">
              {getInstructions(instructionsGame).map((rule, idx) => (
                <li key={idx} className="flex items-start gap-2">
                  <span className="text-blue-600 font-bold font-mono">{idx + 1}.</span>
                  <span>{rule}</span>
                </li>
              ))}
            </ul>

            <button
              type="button"
              onClick={() => setInstructionsGame(null)}
              className="w-full py-2.5 min-h-[44px] bg-slate-900 dark:bg-white text-white dark:text-slate-900 rounded-xl text-xs font-bold transition-colors"
            >
              Close
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
