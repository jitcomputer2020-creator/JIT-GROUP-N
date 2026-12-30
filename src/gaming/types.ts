// @LOCKED-CORE: DO NOT MODIFY EXISTING LOGIC OR LAYOUT
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Unified JIT Gaming Arena Type Definitions
 * Single-source-of-truth room, player, Tank Battle, and board-game schemas
 * synced via Firestore `game_rooms/{roomCode}` on project `jit-homepage`.
 */

import { AIDifficulty } from '../types/multiplayer';

export type GamingGameId = 'tank_battle' | 'ludo' | 'carrom' | 'chess' | 'racing' | 'quiz';
export type GamingMode = 'friend' | 'random' | 'open_group' | 'ai';
export type GamingDifficulty = AIDifficulty;

export const CORE_GAMING_IDS: GamingGameId[] = [
  'tank_battle',
  'ludo',
  'carrom',
  'chess',
  'racing',
  'quiz',
];

export interface GamingGameMeta {
  id: GamingGameId;
  name: string;
  subtitle: string;
  playersLabel: string;
  turnBased: boolean;
  maxSeats: number;
  winPoints: number;
  instructions: string[];
}

export const GAMING_CATALOG: GamingGameMeta[] = [
  {
    id: 'tank_battle',
    name: 'Tank Battle',
    subtitle: '2-Player Live Arena · Bots & Power-Ups',
    playersLabel: '2 Players + 4 Bots',
    turnBased: false,
    maxSeats: 2,
    winPoints: 60,
    instructions: [
      'Host (P1) spawns at South Base in Cyan; Opponent (P2) spawns at North Base in Gold.',
      'Use WASD / Arrow Keys or the touch joystick to steer, and Space / Fire to shoot.',
      'Enemy AI patrol tanks target whichever human player is closer.',
      'Collect Shield, Rapid Fire, and Speed power-ups; first to 5 kills or capture wins!',
    ],
  },
  {
    id: 'ludo',
    name: 'Ludo',
    subtitle: 'Classic 15×15 Race · Safe Stars & Captures',
    playersLabel: '2–4 Players',
    turnBased: true,
    maxSeats: 4,
    winPoints: 50,
    instructions: [
      'Roll a 6 to bring a token out of your corner yard onto the track.',
      'Roll a 6, capture an opponent token, or reach Home to earn a bonus roll.',
      'Star squares protect all tokens from capture. First player to bring all 4 tokens Home wins.',
    ],
  },
  {
    id: 'carrom',
    name: 'Carrom',
    subtitle: '2D Physics Striker · Queen +30 Bonus',
    playersLabel: '2 Players',
    turnBased: true,
    maxSeats: 2,
    winPoints: 55,
    instructions: [
      'Slide along your baseline to position the striker, drag back to aim & set power, and release to shoot.',
      'Pocket White or Black coins (+10 pts) to keep your turn; sink the Red Queen for +30 pts.',
      'Sinking the striker triggers a -5 pt foul and returns turn to your opponent.',
    ],
  },
  {
    id: 'chess',
    name: 'Chess',
    subtitle: 'Full Legal Rules · Check, Checkmate & Promotion',
    playersLabel: '2 Players',
    turnBased: true,
    maxSeats: 2,
    winPoints: 65,
    instructions: [
      'Player 1 commands White pieces; Player 2 or AI Bot commands Black pieces.',
      'Tap any piece to view legal destination highlights; pawns auto-promote to Queen on the back rank.',
      'Deliver Checkmate before your 12-second turn timer expires!',
    ],
  },
  {
    id: 'racing',
    name: 'Turbo Racing',
    subtitle: 'Live Circuit Sprint · Nitro Boost & Obstacles',
    playersLabel: '2 Players',
    turnBased: false,
    maxSeats: 2,
    winPoints: 55,
    instructions: [
      'Steer left/right with A/D or Arrow Keys (or touch buttons) to dodge road barriers.',
      'Hit glowing Nitro pads or tap Boost to surge ahead and gain extra speed.',
      'Both racers sync live on the same track — first car to finish 7,500m wins!',
    ],
  },
  {
    id: 'quiz',
    name: 'Quiz Battle',
    subtitle: '70% Computer Science · 30% Campus Trivia',
    playersLabel: '2 Players',
    turnBased: true,
    maxSeats: 2,
    winPoints: 55,
    instructions: [
      'Answer 10 rapid-fire questions shared in sync between both players.',
      'Correct answers award +100 pts plus a speed bonus.',
      'Each question runs on a 12-second countdown so matches never stall.',
    ],
  },
];

export interface GamingActor {
  uid: string;
  phone10: string;
  name: string;
  avatar: string;
}

export interface GamingSeat {
  seatIndex: number;
  uid: string;
  phone10?: string;
  name: string;
  avatar: string;
  isBot: boolean;
  color: string;
  role: 'P1' | 'P2' | 'P3' | 'P4';
}

export interface TankLiveState {
  uid: string;
  name: string;
  role: 'P1' | 'P2';
  color: string;
  x: number;
  y: number;
  angle: number;
  hp: number;
  maxHp: number;
  score: number;
  kills: number;
  isAlive: boolean;
  shieldUntil: number;
  rapidUntil: number;
  speedUntil: number;
  respawnAt: number;
  updatedAt: number;
}

export interface TankLiveBullet {
  id: string;
  ownerUid: string;
  color: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  createdAt: number;
}

export interface TankLiveHitEvent {
  id: string;
  kind: 'hit' | 'ko';
  bulletId: string;
  attackerUid: string;
  targetUid: string;
  dmg: number;
  ts: number;
}

export interface TankPowerUpItem {
  id: string;
  type: 'shield' | 'rapid' | 'speed';
  x: number;
  y: number;
}

export interface RacingRacerState {
  uid: string;
  name: string;
  role: 'P1' | 'P2';
  color: string;
  distance: number; // 0..7500
  laneX: number; // -1..1
  x?: number; // 0..800 horizontal canvas coordinate
  lane?: number; // 0..2 track lane index
  lap?: number; // 1..1
  speed: number;
  nitro: number; // 0..100
  finished: boolean;
  finishTimeMs: number | null;
  updatedAt: number;
}

export interface RoomChatEntry {
  id: string;
  senderUid: string;
  senderName: string;
  text: string;
  createdAt: number;
}

export interface RoomReactionEntry {
  id: string;
  emoji: string;
  senderName: string;
  createdAt: number;
}

export interface CarromLiveInput {
  uid: string;
  strikerX: number;
  strikerY: number;
  aimX?: number | null;
  aimY?: number | null;
  angle?: number | null;
  power?: number | null;
  isDragging?: boolean;
  updatedAt: number;
}

export interface CarromShotBroadcast {
  shotId: string;
  shooterUid: string;
  strikerX: number;
  strikerY: number;
  vx: number;
  vy: number;
  angle: number;
  power: number;
  createdAt: number;
}

export interface LivePositionEntry {
  x: number;
  y?: number;
  angle?: number;
  laneX?: number;
  distance?: number;
  speed?: number;
  updatedAt: number;
}

export type RoomPhase = 'waiting' | 'playing' | 'animating' | 'finished';

export interface GameRoomDoc {
  roomCode: string;
  gameId: GamingGameId;
  mode: GamingMode;
  status: 'waiting' | 'playing' | 'finished';
  phase?: RoomPhase;
  hostUid: string;
  guestUid?: string | null;
  players?: string[];
  seats: GamingSeat[];
  maxSeats: number;
  isOpenGroup: boolean;
  isBotMatch: boolean;
  difficulty: GamingDifficulty;
  currentTurnIndex: number;
  currentTurnUid?: string;
  turnNumber?: number;
  roundNumber?: number;
  moveSeq?: number;
  turnStartedAt: number;
  diceValue: number | null;
  boardState: any;
  liveTanks?: Record<string, TankLiveState>;
  liveBullets?: TankLiveBullet[];
  liveBulletsByUid?: Record<string, TankLiveBullet[]>;
  liveHitsByUid?: Record<string, TankLiveHitEvent[]>;
  liveRacers?: Record<string, RacingRacerState>;
  livePositions?: Record<string, LivePositionEntry>;
  liveInput?: CarromLiveInput | null;
  lastShot?: CarromShotBroadcast | null;
  lastMove?: Record<string, any> | null;
  scores: Record<string, number>;
  winnerUid: string | null;
  isDraw: boolean;
  lastActionText: string;
  chatMessages: RoomChatEntry[];
  reactions: RoomReactionEntry[];
  createdAt: number;
  updatedAt: number;
}

export const BOT_UID = 'bot_jit_ai';
export const HUMAN_TURN_LIMIT_SEC = 12;
export const BOT_AUTOPLAY_DELAY_MS = 1000;
export const RANDOM_QUEUE_WAIT_MS = 5000;
