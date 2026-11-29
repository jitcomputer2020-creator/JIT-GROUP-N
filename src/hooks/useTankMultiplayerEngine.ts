/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * TankMultiplayerEngine — Unified Symmetric Real-Time Networking Engine for Tank Battle 2D
 * Runs identically on Host (P1) and Guest (P2) at 20 FPS (50ms) over WebRTC RTCDataChannel ("tank-live-sync")
 * and Firestore `tank_live_rooms/{roomId}`, with zero asymmetric rendering or listener branches.
 */

import { useEffect, useRef } from 'react';
import {
  buildTankSessionPlayerKey,
  normalizeRoomId,
  pushFirestoreTankSlice,
  pushTankLivePlayerState,
  pushTankLiveWorldState,
  subscribeToTankBattleRoom,
  subscribeToTankLivePlayers,
  subscribeToTankLiveRoom,
} from '../lib/firebase';
import {
  TankBattleSyncedState,
  TankSyncedPowerUp,
  TankSyncedShot,
} from '../types/multiplayer';

export interface TankPlayerLiveEntry {
  playerKey: string;
  uid?: string;
  name: string;
  x: number;
  y: number;
  vx?: number;
  vy?: number;
  angle: number;
  turretAngle?: number;
  renderX: number;
  renderY: number;
  renderAngle: number;
  targetX: number;
  targetY: number;
  targetAngle: number;
  hp: number;
  maxHp: number;
  kills: number;
  isAlive: boolean;
  team: 'south' | 'north';
  color: string;
  spawnProtectionUntil?: number;
  shieldUntil?: number;
  rapidUntil?: number;
  speedUntil?: number;
  updatedAt: number;
}

export interface TankBotLiveEntry {
  id: string;
  name: string;
  isBot: true;
  team: 'south' | 'north';
  laneIndex?: number;
  x: number;
  y: number;
  renderX: number;
  renderY: number;
  renderAngle: number;
  targetX: number;
  targetY: number;
  targetAngle: number;
  vx?: number;
  vy?: number;
  angle: number;
  turretAngle?: number;
  hp: number;
  maxHp: number;
  isAlive: boolean;
  kills: number;
  cooldownUntil: number;
  patrolCenterX?: number;
  patrolCenterY?: number;
  aiGoalX?: number;
  aiGoalY?: number;
  aiRetargetAt?: number;
  updatedAt: number;
}

export interface TankLiveSyncStats {
  activeTanks: number;
  expectedTanks: number;
}

export interface TankEngineCallbacks {
  onRoundReset?: (roundStartId: string, countdownStartedAt: number | null) => void;
  onRemoteShot?: (shot: TankSyncedShot) => void;
  onRemotePowerUpClaimed?: (powerUpId: string, byKey: string) => void;
  onBotHitReported?: (hitKey: string, dmg: number) => void;
  onMatchEnd?: (winnerId: string | null, winnerName: string | null, claimRewardBy: Record<string, boolean>) => void;
  onSyncStatsChange?: (stats: TankLiveSyncStats) => void;
}

export interface TankEngineOptions {
  roomId: string | null | undefined;
  isMultiplayer: boolean;
  isSpectator: boolean;
  myPlayerKey: string;
  myDisplayName: string;
  expectedPlayersCount: number;
  sendDataChannel?: (payload: unknown) => void;
  subscribeDataChannel?: (listener: (data: any, fromPeerId: string) => void) => () => void;
  onFastSync?: (slice: TankBattleSyncedState) => void;
  callbacks: TankEngineCallbacks;
}

export class TankMultiplayerEngine {
  public playersByKey: Record<string, TankPlayerLiveEntry> = {};
  public botsByKey: Record<string, TankBotLiveEntry> = {};
  public brokenTiles: Record<string, boolean> = {};
  public claimedPowerUps: Record<string, string> = {};
  public botHits: Record<string, number> = {};
  public powerUps: TankSyncedPowerUp[] = [];
  public flagUnlocked = false;
  public finished = false;
  public winnerId: string | null = null;
  public winnerName: string | null = null;
  public matchRewardClaimedBy: Record<string, boolean> = {};
  public roundStartId = '';
  public countdownStartedAt: number | null = null;

  private roomId = '';
  private isMultiplayer = false;
  private isSpectator = false;
  private myPlayerKey = 'player';
  private expectedPlayersCount = 1;
  private sendDataChannel?: (payload: unknown) => void;
  private onFastSync?: (slice: TankBattleSyncedState) => void;
  private callbacks: TankEngineCallbacks = {};

  private unsubLiveRoom: (() => void) | null = null;
  private unsubLivePlayers: (() => void) | null = null;
  private unsubRoomMeta: (() => void) | null = null;
  private unsubDataChannel: (() => void) | null = null;
  private broadcastTimerId: number | null = null;
  private statsTimerId: number | null = null;
  private playerWriteInFlight = false;
  private worldWriteInFlight = false;
  private lastBotsBroadcastAt = 0;
  private seenShots = new Set<string>();
  private lastStatsSignature = '';

  public configure(opts: TankEngineOptions): void {
    const cleanRoom = normalizeRoomId(String(opts.roomId || ''));
    const roomChanged =
      cleanRoom !== this.roomId ||
      opts.isMultiplayer !== this.isMultiplayer ||
      opts.myPlayerKey !== this.myPlayerKey;

    this.isMultiplayer = opts.isMultiplayer;
    this.isSpectator = opts.isSpectator;
    this.myPlayerKey = opts.myPlayerKey;
    this.expectedPlayersCount = Math.max(1, opts.expectedPlayersCount);
    this.sendDataChannel = opts.sendDataChannel;
    this.onFastSync = opts.onFastSync;
    this.callbacks = opts.callbacks;

    if (roomChanged) {
      this.detach();
      this.roomId = cleanRoom;
      if (this.isMultiplayer && this.roomId) {
        this.attach(opts.subscribeDataChannel);
      } else {
        this.emitSyncStats();
      }
    }
  }

  private attach(
    subscribeDataChannel?: (listener: (data: any, fromPeerId: string) => void) => () => void
  ): void {
    const roomCode = this.roomId;
    if (!roomCode) return;

    this.unsubLiveRoom = subscribeToTankLiveRoom(roomCode, (data) => {
      this.applyFirestoreSnapshot(data);
    });

    this.unsubLivePlayers = subscribeToTankLivePlayers(roomCode, (playersList) => {
      let updatedAny = false;
      playersList.forEach((p) => {
        if (p.roundStartId && this.roundStartId && p.roundStartId !== this.roundStartId) {
          return;
        }
        this.mergeRemotePlayer(p);
        updatedAny = true;
      });
      if (updatedAny) {
        this.emitSyncStats();
      }
    });

    this.unsubRoomMeta = subscribeToTankBattleRoom(roomCode, ({ tankBattle, players }) => {
      if (Array.isArray(players) && players.length > 0) {
        this.expectedPlayersCount = Math.max(2, players.length);
      }
      if (!tankBattle) return;
      const incomingStartId = String(tankBattle.roundStartId || tankBattle._startId || '');
      if (incomingStartId && incomingStartId !== this.roundStartId && !tankBattle.finished) {
        this.resetWorldForRound(
          incomingStartId,
          typeof tankBattle.countdownStartedAt === 'number' ? tankBattle.countdownStartedAt : null
        );
        this.callbacks.onRoundReset?.(
          incomingStartId,
          typeof tankBattle.countdownStartedAt === 'number' ? tankBattle.countdownStartedAt : null
        );
      }
      if (tankBattle.bots && Object.keys(this.botsByKey).length === 0) {
        this.mergeBotsPayload(tankBattle.bots, Number(tankBattle.updatedAtMs || Date.now()));
      }
      if (tankBattle.finished && !this.finished) {
        this.finished = true;
        this.winnerId = tankBattle.winnerId ?? null;
        this.winnerName = tankBattle.winnerName ?? null;
        this.matchRewardClaimedBy = {
          ...this.matchRewardClaimedBy,
          ...(tankBattle.matchRewardClaimedBy || {}),
        };
        this.callbacks.onMatchEnd?.(this.winnerId, this.winnerName, this.matchRewardClaimedBy);
      }
    });

    if (subscribeDataChannel) {
      this.unsubDataChannel = subscribeDataChannel((msg) => {
        this.handleDataChannelPacket(msg);
      });
    }

    // Symmetric 60ms state broadcast for BOTH Host (P1) and Guest (P2)
    this.broadcastTimerId = window.setInterval(() => {
      this.broadcastLocalPlayerTick();
    }, 60);

    // Emit Live Sync diagnostics every 250ms
    this.statsTimerId = window.setInterval(() => {
      this.emitSyncStats();
    }, 250);
  }

  public detach(): void {
    if (this.unsubLiveRoom) {
      this.unsubLiveRoom();
      this.unsubLiveRoom = null;
    }
    if (this.unsubLivePlayers) {
      this.unsubLivePlayers();
      this.unsubLivePlayers = null;
    }
    if (this.unsubRoomMeta) {
      this.unsubRoomMeta();
      this.unsubRoomMeta = null;
    }
    if (this.unsubDataChannel) {
      this.unsubDataChannel();
      this.unsubDataChannel = null;
    }
    if (this.broadcastTimerId !== null) {
      window.clearInterval(this.broadcastTimerId);
      this.broadcastTimerId = null;
    }
    if (this.statsTimerId !== null) {
      window.clearInterval(this.statsTimerId);
      this.statsTimerId = null;
    }
    this.playerWriteInFlight = false;
    this.worldWriteInFlight = false;
  }

  public resetWorldForRound(roundStartId: string, countdownStartedAt: number | null): void {
    this.roundStartId = roundStartId;
    this.countdownStartedAt = countdownStartedAt;
    this.brokenTiles = {};
    this.claimedPowerUps = {};
    this.botHits = {};
    this.powerUps = [];
    this.flagUnlocked = false;
    this.finished = false;
    this.winnerId = null;
    this.winnerName = null;
    this.matchRewardClaimedBy = {};
    this.seenShots.clear();

    // Preserve only local entry if already created, drop remote entries in-place so playersByKeyRef stays bound
    Object.keys(this.playersByKey).forEach((k) => {
      if (k !== this.myPlayerKey) {
        delete this.playersByKey[k];
      }
    });
    this.emitSyncStats();
  }

  public setLocalPlayerState(state: Omit<TankPlayerLiveEntry, 'renderX' | 'renderY' | 'renderAngle' | 'targetX' | 'targetY' | 'targetAngle'>): void {
    this.playersByKey[this.myPlayerKey] = {
      ...state,
      playerKey: this.myPlayerKey,
      renderX: state.x,
      renderY: state.y,
      renderAngle: state.angle,
      targetX: state.x,
      targetY: state.y,
      targetAngle: state.angle,
    };
  }

  public getLocalPlayer(): TankPlayerLiveEntry | undefined {
    return this.playersByKey[this.myPlayerKey];
  }

  public broadcastLocalPlayerTick(forceFirestore = false): void {
    if (!this.isMultiplayer || !this.roomId || this.isSpectator || this.finished) return;
    const local = this.playersByKey[this.myPlayerKey];
    if (!local) return;

    const now = Date.now();
    local.updatedAt = now;

    const wirePlayer = {
      playerKey: this.myPlayerKey,
      uid: local.uid || this.myPlayerKey,
      name: local.name,
      x: Math.round(local.x),
      y: Math.round(local.y),
      vx: Math.round(local.vx || 0),
      vy: Math.round(local.vy || 0),
      angle: Number(local.angle.toFixed(3)),
      turretAngle: Number((local.turretAngle ?? local.angle).toFixed(3)),
      hp: local.hp,
      maxHp: local.maxHp,
      kills: local.kills,
      isAlive: local.isAlive,
      team: local.team,
      color: local.color,
      spawnProtectionUntil: local.spawnProtectionUntil || 0,
      shieldUntil: local.shieldUntil || 0,
      rapidUntil: local.rapidUntil || 0,
      speedUntil: local.speedUntil || 0,
      roundStartId: this.roundStartId,
      updatedAt: now,
    };

    // 1. WebRTC RTCDataChannel ("tank-live-sync") — ultra-low latency 20 FPS P2P
    if (this.sendDataChannel) {
      this.sendDataChannel({
        type: 'PLAYER_STATE',
        roomId: this.roomId,
        player: wirePlayer,
      });
    }

    // 2. Fast Socket / BroadcastChannel fallback (for same-browser / local WS mirror)
    if (this.onFastSync) {
      this.onFastSync({
        players: { [this.myPlayerKey]: wirePlayer as any },
        byPlayerId: this.myPlayerKey,
        updatedAt: now,
        ts: now,
      });
    }

    // 3. Firestore `tank_live_rooms/{String(roomId)}` (`players.${playerKey}`)
    if (!this.playerWriteInFlight || forceFirestore) {
      this.playerWriteInFlight = true;
      void pushTankLivePlayerState(this.roomId, this.myPlayerKey, wirePlayer).finally(() => {
        this.playerWriteInFlight = false;
      });
    }
  }

  public broadcastBotsState(params: {
    botShots: TankSyncedShot[];
    powerUps: TankSyncedPowerUp[];
    flagUnlocked: boolean;
    force?: boolean;
  }): void {
    if (!this.isMultiplayer || !this.roomId || this.finished) return;
    const now = Date.now();
    if (!params.force && now - this.lastBotsBroadcastAt < 100) return;
    this.lastBotsBroadcastAt = now;

    const botsWire: Record<string, any> = {};
    Object.values(this.botsByKey).forEach((b) => {
      botsWire[b.id] = {
        id: b.id,
        name: b.name,
        isBot: true,
        team: b.team,
        ...(typeof b.laneIndex === 'number' ? { laneIndex: b.laneIndex } : {}),
        x: Math.round(b.x),
        y: Math.round(b.y),
        vx: Math.round(b.vx || 0),
        vy: Math.round(b.vy || 0),
        angle: Number(b.angle.toFixed(3)),
        turretAngle: Number((b.turretAngle ?? b.angle).toFixed(3)),
        hp: b.hp,
        maxHp: b.maxHp,
        isAlive: b.isAlive,
        alive: b.isAlive,
        kills: b.kills,
        updatedAt: now,
      };
    });

    if (this.sendDataChannel) {
      this.sendDataChannel({
        type: 'BOTS_STATE',
        roomId: this.roomId,
        bots: botsWire,
        botShots: params.botShots,
        powerUps: params.powerUps,
        flagUnlocked: params.flagUnlocked,
        updatedAt: now,
      });
    }

    if (!this.worldWriteInFlight || params.force) {
      this.worldWriteInFlight = true;
      void pushTankLiveWorldState(this.roomId, {
        bots: botsWire,
        botShots: params.botShots,
        powerUps: params.powerUps,
        flagUnlocked: params.flagUnlocked,
      }).finally(() => {
        this.worldWriteInFlight = false;
      });
    }
  }

  public broadcastShot(shot: TankSyncedShot): void {
    if (!this.isMultiplayer || !this.roomId) return;
    this.seenShots.add(shot.id);
    if (this.sendDataChannel) {
      this.sendDataChannel({
        type: 'SHOT_EVENT',
        roomId: this.roomId,
        shot,
      });
    }
    if (this.onFastSync) {
      this.onFastSync({
        bullets: { [shot.id]: shot },
        byPlayerId: this.myPlayerKey,
        updatedAt: Date.now(),
      });
    }
  }

  public broadcastBrokenBrick(tileKey: string): void {
    this.brokenTiles[tileKey] = true;
    if (!this.isMultiplayer || !this.roomId) return;
    if (this.sendDataChannel) {
      this.sendDataChannel({
        type: 'BRICK_EVENT',
        roomId: this.roomId,
        tileKey,
      });
    }
    void pushTankLiveWorldState(this.roomId, {
      destroyedBricks: { [tileKey]: true },
    });
  }

  public broadcastPowerUpClaim(powerUpId: string): void {
    this.claimedPowerUps[powerUpId] = this.myPlayerKey;
    this.powerUps = this.powerUps.filter((p) => p.id !== powerUpId);
    if (!this.isMultiplayer || !this.roomId) return;
    if (this.sendDataChannel) {
      this.sendDataChannel({
        type: 'POWERUP_CLAIM',
        roomId: this.roomId,
        powerUpId,
        byKey: this.myPlayerKey,
      });
    }
    void pushTankLiveWorldState(this.roomId, {
      claimedPowerUps: { [powerUpId]: this.myPlayerKey },
    });
  }

  public broadcastBotHit(hitKey: string, dmg: number): void {
    this.botHits[hitKey] = dmg;
    if (!this.isMultiplayer || !this.roomId) return;
    if (this.sendDataChannel) {
      this.sendDataChannel({
        type: 'BOT_HIT',
        roomId: this.roomId,
        hitKey,
        dmg,
      });
    }
    void pushTankLiveWorldState(this.roomId, {
      botHits: { [hitKey]: dmg },
    });
  }

  public broadcastMatchEnd(winnerId: string, winnerName: string, claimReward: boolean): void {
    this.finished = true;
    this.winnerId = winnerId;
    this.winnerName = winnerName;
    if (claimReward) {
      this.matchRewardClaimedBy[this.myPlayerKey] = true;
    }
    if (!this.isMultiplayer || !this.roomId) return;

    if (this.sendDataChannel) {
      this.sendDataChannel({
        type: 'MATCH_END',
        roomId: this.roomId,
        winnerId,
        winnerName,
        matchRewardClaimedBy: this.matchRewardClaimedBy,
      });
    }

    void pushTankLiveWorldState(this.roomId, {
      finished: true,
      winnerId,
      winnerName,
      flagUnlocked: this.flagUnlocked,
      ...(claimReward ? { matchRewardClaimedBy: { [this.myPlayerKey]: true } } : {}),
    });

    void pushFirestoreTankSlice(this.roomId, {
      actorId: this.myPlayerKey,
      winnerId,
      winnerName,
      finished: true,
      matchRewardClaimed: claimReward,
    });
  }

  public mergeExternalFastSync(slice: TankBattleSyncedState | null | undefined): void {
    if (!slice || typeof slice !== 'object' || !this.isMultiplayer) return;
    if (slice.players && typeof slice.players === 'object') {
      Object.values(slice.players).forEach((p: any) => this.mergeRemotePlayer(p));
      this.emitSyncStats();
    }
    if (slice.bullets && typeof slice.bullets === 'object') {
      Object.values(slice.bullets).forEach((s) => {
        if (s?.id && !this.seenShots.has(s.id) && s.ownerId !== this.myPlayerKey) {
          this.seenShots.add(s.id);
          this.callbacks.onRemoteShot?.(s);
        }
      });
    }
  }

  private handleDataChannelPacket(msg: any): void {
    if (!msg || typeof msg !== 'object') return;
    if (msg.roomId && normalizeRoomId(String(msg.roomId)) !== this.roomId) return;

    switch (msg.type) {
      case 'PLAYER_STATE':
        if (msg.player) {
          this.mergeRemotePlayer(msg.player);
          this.emitSyncStats();
        }
        break;
      case 'BOTS_STATE':
        this.mergeBotsPayload(msg.bots, Number(msg.updatedAt || Date.now()));
        if (Array.isArray(msg.botShots)) {
          msg.botShots.forEach((s: TankSyncedShot) => {
            if (s?.id && !this.seenShots.has(s.id)) {
              this.seenShots.add(s.id);
              this.callbacks.onRemoteShot?.(s);
            }
          });
        }
        if (Array.isArray(msg.powerUps)) {
          this.powerUps = msg.powerUps.filter((p: TankSyncedPowerUp) => !this.claimedPowerUps[p.id]);
        }
        if (msg.flagUnlocked) {
          this.flagUnlocked = true;
        }
        break;
      case 'SHOT_EVENT':
        if (msg.shot?.id && !this.seenShots.has(msg.shot.id)) {
          this.seenShots.add(msg.shot.id);
          this.callbacks.onRemoteShot?.(msg.shot);
        }
        break;
      case 'BRICK_EVENT':
        if (msg.tileKey) {
          this.brokenTiles[String(msg.tileKey)] = true;
        }
        break;
      case 'POWERUP_CLAIM':
        if (msg.powerUpId) {
          const puId = String(msg.powerUpId);
          const byKey = String(msg.byKey || '');
          const firstTime = !this.claimedPowerUps[puId];
          this.claimedPowerUps[puId] = byKey;
          this.powerUps = this.powerUps.filter((p) => p.id !== puId);
          if (firstTime && byKey !== this.myPlayerKey) {
            this.callbacks.onRemotePowerUpClaimed?.(puId, byKey);
          }
        }
        break;
      case 'BOT_HIT':
        if (msg.hitKey && Number.isFinite(msg.dmg)) {
          this.botHits[String(msg.hitKey)] = Number(msg.dmg);
          this.callbacks.onBotHitReported?.(String(msg.hitKey), Number(msg.dmg));
        }
        break;
      case 'MATCH_END':
        if (!this.finished) {
          this.finished = true;
          this.winnerId = msg.winnerId ?? null;
          this.winnerName = msg.winnerName ?? null;
          if (msg.matchRewardClaimedBy && typeof msg.matchRewardClaimedBy === 'object') {
            this.matchRewardClaimedBy = {
              ...this.matchRewardClaimedBy,
              ...msg.matchRewardClaimedBy,
            };
          }
          this.callbacks.onMatchEnd?.(this.winnerId, this.winnerName, this.matchRewardClaimedBy);
        }
        break;
      default:
        break;
    }
  }

  private applyFirestoreSnapshot(data: Record<string, any>): void {
    const incomingStartId = String(data.roundStartId || '');
    if (incomingStartId && incomingStartId !== this.roundStartId && !data.finished) {
      this.resetWorldForRound(
        incomingStartId,
        typeof data.countdownStartedAt === 'number' ? data.countdownStartedAt : null
      );
      this.callbacks.onRoundReset?.(
        incomingStartId,
        typeof data.countdownStartedAt === 'number' ? data.countdownStartedAt : null
      );
    }

    if (data.players && typeof data.players === 'object') {
      Object.entries(data.players).forEach(([key, p]) => {
        if (p && typeof p === 'object') {
          const pObj = p as Record<string, any>;
          if (pObj.roundStartId && this.roundStartId && pObj.roundStartId !== this.roundStartId) {
            return;
          }
          this.mergeRemotePlayer({ ...pObj, playerKey: pObj.playerKey || key });
        }
      });
      this.emitSyncStats();
    }

    if (data.bots && typeof data.bots === 'object') {
      this.mergeBotsPayload(data.bots, Number(data.updatedAt || Date.now()));
    }

    if (Array.isArray(data.botShots)) {
      data.botShots.forEach((s: TankSyncedShot) => {
        if (s?.id && !this.seenShots.has(s.id) && Date.now() - (s.createdAtMs || 0) < 2500) {
          this.seenShots.add(s.id);
          this.callbacks.onRemoteShot?.(s);
        }
      });
    }

    if (data.destroyedBricks && typeof data.destroyedBricks === 'object') {
      Object.entries(data.destroyedBricks).forEach(([tileKey, val]) => {
        if (val) this.brokenTiles[tileKey] = true;
      });
    }

    if (data.claimedPowerUps && typeof data.claimedPowerUps === 'object') {
      Object.entries(data.claimedPowerUps).forEach(([puId, byKey]) => {
        const already = Boolean(this.claimedPowerUps[puId]);
        this.claimedPowerUps[puId] = String(byKey);
        this.powerUps = this.powerUps.filter((p) => p.id !== puId);
        if (!already && String(byKey) !== this.myPlayerKey) {
          this.callbacks.onRemotePowerUpClaimed?.(puId, String(byKey));
        }
      });
    }

    if (Array.isArray(data.powerUps)) {
      this.powerUps = data.powerUps.filter((p: TankSyncedPowerUp) => !this.claimedPowerUps[p.id]);
    }

    if (data.botHits && typeof data.botHits === 'object') {
      Object.entries(data.botHits).forEach(([hitKey, dmg]) => {
        if (Number.isFinite(dmg) && !this.botHits[hitKey]) {
          this.botHits[hitKey] = Number(dmg);
          this.callbacks.onBotHitReported?.(hitKey, Number(dmg));
        }
      });
    }

    if (data.flagUnlocked) {
      this.flagUnlocked = true;
    }

    if (data.matchRewardClaimedBy && typeof data.matchRewardClaimedBy === 'object') {
      this.matchRewardClaimedBy = {
        ...this.matchRewardClaimedBy,
        ...data.matchRewardClaimedBy,
      };
    }

    if (data.finished && !this.finished) {
      this.finished = true;
      this.winnerId = data.winnerId ?? null;
      this.winnerName = data.winnerName ?? null;
      this.callbacks.onMatchEnd?.(this.winnerId, this.winnerName, this.matchRewardClaimedBy);
    }
  }

  public mergeRemotePlayer(raw: any): void {
    if (!raw || typeof raw !== 'object') return;
    const rawKey = String(raw.playerKey || raw.uid || raw.id || '').trim();
    if (!rawKey) return;
    const safeKey = buildTankSessionPlayerKey(rawKey);
    if (safeKey === this.myPlayerKey) return;

    const incomingUpdatedAt = Number(raw.updatedAt ?? raw.ts ?? raw.updatedAtMs ?? 0);
    if (incomingUpdatedAt <= 0) return;

    const existing = this.playersByKey[safeKey];
    if (existing && existing.updatedAt > incomingUpdatedAt) return;

    const x = Number(raw.x ?? existing?.x ?? 800);
    const y = Number(raw.y ?? existing?.y ?? 1090);
    const angle = Number(raw.angle ?? existing?.angle ?? -Math.PI / 2);
    const turretAngle = Number(raw.turretAngle ?? angle);
    const snap =
      !existing ||
      Math.hypot(x - existing.renderX, y - existing.renderY) > 280;

    this.playersByKey[safeKey] = {
      playerKey: safeKey,
      uid: String(raw.uid || safeKey),
      name: String(raw.name || existing?.name || 'Commander'),
      x,
      y,
      vx: Number(raw.vx ?? existing?.vx ?? 0),
      vy: Number(raw.vy ?? existing?.vy ?? 0),
      angle,
      turretAngle,
      renderX: snap ? x : existing.renderX,
      renderY: snap ? y : existing.renderY,
      renderAngle: snap ? turretAngle : existing.renderAngle,
      targetX: x,
      targetY: y,
      targetAngle: turretAngle,
      hp: Number(raw.hp ?? existing?.hp ?? 100),
      maxHp: Number(raw.maxHp ?? existing?.maxHp ?? 100),
      kills: Number(raw.kills ?? existing?.kills ?? 0),
      isAlive:
        typeof raw.isAlive === 'boolean'
          ? raw.isAlive
          : typeof raw.alive === 'boolean'
          ? raw.alive
          : Number(raw.hp ?? 100) > 0,
      team: raw.team === 'north' ? 'north' : 'south',
      color: String(raw.color || existing?.color || '#10B981'),
      spawnProtectionUntil: Number(raw.spawnProtectionUntil ?? existing?.spawnProtectionUntil ?? 0),
      shieldUntil: Number(raw.shieldUntil ?? existing?.shieldUntil ?? 0),
      rapidUntil: Number(raw.rapidUntil ?? existing?.rapidUntil ?? 0),
      speedUntil: Number(raw.speedUntil ?? existing?.speedUntil ?? 0),
      updatedAt: incomingUpdatedAt,
    };
  }

  private mergeBotsPayload(rawBots: any, stamp: number): void {
    const entries: any[] = Array.isArray(rawBots)
      ? rawBots
      : rawBots && typeof rawBots === 'object'
      ? Object.values(rawBots)
      : [];
    if (entries.length === 0) return;

    entries.forEach((b) => {
      if (!b || typeof b !== 'object' || !b.id) return;
      const bid = String(b.id);
      const prev = this.botsByKey[bid];
      const bx = Number(b.x ?? prev?.x ?? 800);
      const by = Number(b.y ?? prev?.y ?? 300);
      const bAngle = Number(b.turretAngle ?? b.angle ?? prev?.angle ?? Math.PI / 2);
      const bAlive =
        typeof b.isAlive === 'boolean'
          ? b.isAlive
          : typeof b.alive === 'boolean'
          ? b.alive
          : Number(b.hp ?? 100) > 0;
      const snap = !prev || Math.hypot(bx - prev.renderX, by - prev.renderY) > 260;

      this.botsByKey[bid] = {
        ...(prev || {}),
        id: bid,
        name: String(b.name || prev?.name || 'Vanguard Bot'),
        isBot: true,
        team: b.team === 'south' ? 'south' : 'north',
        laneIndex: typeof b.laneIndex === 'number' ? b.laneIndex : prev?.laneIndex,
        x: bx,
        y: by,
        renderX: snap ? bx : prev.renderX,
        renderY: snap ? by : prev.renderY,
        renderAngle: snap ? bAngle : prev.renderAngle,
        targetX: bx,
        targetY: by,
        targetAngle: bAngle,
        vx: Number(b.vx ?? 0),
        vy: Number(b.vy ?? 0),
        angle: Number(b.angle ?? bAngle),
        turretAngle: bAngle,
        hp: Number(b.hp ?? prev?.hp ?? 100),
        maxHp: Number(b.maxHp ?? prev?.maxHp ?? 100),
        isAlive: bAlive,
        kills: Number(b.kills ?? prev?.kills ?? 0),
        cooldownUntil: prev?.cooldownUntil ?? 0,
        patrolCenterX: prev?.patrolCenterX,
        patrolCenterY: prev?.patrolCenterY,
        aiGoalX: prev?.aiGoalX,
        aiGoalY: prev?.aiGoalY,
        aiRetargetAt: prev?.aiRetargetAt,
        updatedAt: Number(b.updatedAt ?? stamp),
      };
    });
  }

  public getLiveSyncStats(): TankLiveSyncStats {
    const cutoff = Date.now() - 10000;
    const activePlayers = Object.values(this.playersByKey).filter(
      (p) => p.playerKey === this.myPlayerKey || p.updatedAt > cutoff
    );
    const activeTanks = Math.max(activePlayers.length, this.playersByKey[this.myPlayerKey] ? 1 : 0);
    const expectedTanks = this.isMultiplayer
      ? Math.max(activeTanks, Math.max(2, this.expectedPlayersCount))
      : 1;
    return { activeTanks, expectedTanks };
  }

  private emitSyncStats(): void {
    const stats = this.getLiveSyncStats();
    const sig = `${stats.activeTanks}/${stats.expectedTanks}`;
    if (sig !== this.lastStatsSignature) {
      this.lastStatsSignature = sig;
      this.callbacks.onSyncStatsChange?.(stats);
    }
  }
}

export function useTankMultiplayerEngine(options: TankEngineOptions) {
  const engineRef = useRef<TankMultiplayerEngine | null>(null);
  if (!engineRef.current) {
    engineRef.current = new TankMultiplayerEngine();
  }

  const playersByKeyRef = useRef<Record<string, TankPlayerLiveEntry>>(engineRef.current.playersByKey);
  const botsByKeyRef = useRef<Record<string, TankBotLiveEntry>>(engineRef.current.botsByKey);

  engineRef.current.configure(options);
  playersByKeyRef.current = engineRef.current.playersByKey;
  botsByKeyRef.current = engineRef.current.botsByKey;

  useEffect(() => {
    const engine = engineRef.current;
    return () => {
      engine?.detach();
    };
  }, []);

  return {
    engine: engineRef.current,
    playersByKey: playersByKeyRef,
    botsByKey: botsByKeyRef,
  };
}
