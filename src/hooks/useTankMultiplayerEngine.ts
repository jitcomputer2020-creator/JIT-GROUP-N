/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * TankMultiplayerEngine (v3) — Unified Real-Time Networking Engine for Tank Battle 2D
 * Stores every player in a dictionary (`playersByKey`) keyed by `uid`, synced via:
 *   1. Firestore `tank_live_rooms/{roomId}/players/{uid}` subcollection
 *   2. Firestore `tank_matches_v3/room_{cleanRoomId}` (`p1` & `p2` slots + bots/shots/bricks)
 *   3. 60fps WebRTC DataChannel MOVE & SHOOT packets
 * Seat P1 -> SOUTH BASE (x=800, y=1120, Cyan) | Seat P2 -> NORTH BASE (x=800, y=80, Gold)
 */

import { useEffect, useRef } from 'react';
import {
  getTankMatchV3DocId,
  isSameUserId,
  normalizeRoomId,
  pushFirestoreTankSlice,
  pushTankLivePlayerState,
  pushTankMatchV3Shot,
  pushTankMatchV3SlotState,
  pushTankMatchV3WorldState,
  subscribeToTankBattleRoom,
  subscribeToTankLivePlayers,
  subscribeToTankMatchV3Room,
} from '../lib/firebase';
import {
  RoomPlayer,
  TankBattleSyncedState,
  TankSyncedPowerUp,
  TankSyncedShot,
} from '../types/multiplayer';

export type TankRole = 'P1' | 'P2';

export const TANK_ACTIVE_WINDOW_MS = 15000;
export const SOUTH_SPAWN = { x: 800, y: 1120, angle: -Math.PI / 2, color: '#06B6D4', accent: '#A5F3FC' } as const;
export const NORTH_SPAWN = { x: 800, y: 80, angle: Math.PI / 2, color: '#F59E0B', accent: '#FDE047' } as const;

export interface TankPlayerLiveEntry {
  playerKey: string;
  role: TankRole;
  uid: string;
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
  remoteTs?: number;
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
  myRole: TankRole;
  myPlayerKey: string;
  myUid?: string;
  myDisplayName: string;
  expectedPlayersCount: number;
  rosterPlayers?: RoomPlayer[];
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
  private roomDocId = '';
  private isMultiplayer = false;
  private isSpectator = false;
  private myRole: TankRole = 'P1';
  private myPlayerKey = '';
  private myUid = '';
  private myDisplayName = 'Commander';
  private expectedPlayersCount = 1;
  private rosterPlayers: RoomPlayer[] = [];
  private sendDataChannel?: (payload: unknown) => void;
  private onFastSync?: (slice: TankBattleSyncedState) => void;
  private callbacks: TankEngineCallbacks = {};

  private isAttached = false;
  private unsubActiveRoom: (() => void) | null = null;
  private unsubLivePlayers: (() => void) | null = null;
  private unsubRoomMeta: (() => void) | null = null;
  private unsubDataChannel: (() => void) | null = null;
  private firestoreTimerId: number | null = null;
  private statsTimerId: number | null = null;
  private playerWriteInFlight = false;
  private liveSubWriteInFlight = false;
  private worldWriteInFlight = false;
  private lastBotsBroadcastAt = 0;
  private lastDcMoveSentAt = 0;
  private seenShots = new Set<string>();
  private lastStatsSignature = '';

  private resolveEntryKey(uid: string | undefined, role?: TankRole): string {
    const cleanUid = String(uid || '').trim();
    if (cleanUid) {
      const existing = this.playersByKey[cleanUid];
      if (existing && role && existing.role !== role) {
        return `${cleanUid}_${role}`;
      }
      return cleanUid;
    }
    return role || 'P1';
  }

  private isSelfEntry(entryKey: string, uid?: string, role?: TankRole): boolean {
    if (entryKey && entryKey === this.myPlayerKey) return true;
    if (role && role === this.myRole) return true;
    if (uid && this.myUid && isSameUserId(uid, this.myUid)) {
      // Only treat same uid as self if role matches or isn't specified
      return !role || role === this.myRole;
    }
    return false;
  }

  public configure(opts: TankEngineOptions): void {
    const cleanRoom = normalizeRoomId(String(opts.roomId || ''));
    const nextDocId = getTankMatchV3DocId(cleanRoom);
    const resolvedUid = String(opts.myUid || opts.myPlayerKey || opts.myRole).trim();
    const resolvedKey = String(opts.myPlayerKey || resolvedUid || opts.myRole).trim();

    const identityChanged =
      cleanRoom !== this.roomId ||
      nextDocId !== this.roomDocId ||
      opts.isMultiplayer !== this.isMultiplayer ||
      opts.myRole !== this.myRole ||
      resolvedKey !== this.myPlayerKey;

    this.roomId = cleanRoom;
    this.roomDocId = nextDocId;
    this.isMultiplayer = opts.isMultiplayer;
    this.isSpectator = opts.isSpectator;
    this.myRole = opts.myRole;
    this.myUid = resolvedUid;
    this.myPlayerKey = resolvedKey;
    this.myDisplayName = opts.myDisplayName || 'Commander';
    this.expectedPlayersCount = opts.isMultiplayer ? Math.max(2, opts.expectedPlayersCount) : 1;
    this.rosterPlayers = Array.isArray(opts.rosterPlayers) ? opts.rosterPlayers : [];
    this.sendDataChannel = opts.sendDataChannel;
    this.onFastSync = opts.onFastSync;
    this.callbacks = opts.callbacks;

    if (identityChanged && this.isAttached) {
      this.detach();
    }

    if (this.isMultiplayer && this.rosterPlayers.length > 0) {
      this.seedRosterPlayers(this.rosterPlayers);
    }
  }

  public syncLifecycle(
    subscribeDataChannel?: (listener: (data: any, fromPeerId: string) => void) => () => void
  ): void {
    if (!this.isMultiplayer || !this.roomId || !this.roomDocId) {
      if (this.isAttached) {
        this.detach();
      }
      this.emitSyncStats();
      return;
    }

    if (!this.isAttached) {
      this.attach(subscribeDataChannel);
    }
  }

  public seedRosterPlayers(players: RoomPlayer[], spawnShieldUntil?: number): void {
    if (!this.isMultiplayer || !Array.isArray(players)) return;
    const now = Date.now();
    const shieldEnd = spawnShieldUntil ?? (this.countdownStartedAt ? this.countdownStartedAt + 6000 : now + 6000);

    players.forEach((rp, idx) => {
      if (!rp?.id) return;
      const seatRole: TankRole = idx === 0 ? 'P1' : 'P2';
      const key = this.resolveEntryKey(rp.id, seatRole);
      if (this.isSelfEntry(key, rp.id, seatRole)) return;
      if (this.playersByKey[key]) return;

      const sp = seatRole === 'P1' ? SOUTH_SPAWN : NORTH_SPAWN;
      this.playersByKey[key] = {
        playerKey: key,
        role: seatRole,
        uid: rp.id,
        name: rp.name || (seatRole === 'P1' ? 'Player 1' : 'Player 2'),
        x: sp.x,
        y: sp.y,
        vx: 0,
        vy: 0,
        angle: sp.angle,
        turretAngle: sp.angle,
        renderX: sp.x,
        renderY: sp.y,
        renderAngle: sp.angle,
        targetX: sp.x,
        targetY: sp.y,
        targetAngle: sp.angle,
        hp: 100,
        maxHp: 100,
        kills: 0,
        isAlive: true,
        team: 'south',
        color: sp.color,
        spawnProtectionUntil: shieldEnd,
        remoteTs: 0,
        updatedAt: now,
      };
    });
    this.emitSyncStats();
  }

  private attach(
    subscribeDataChannel?: (listener: (data: any, fromPeerId: string) => void) => () => void
  ): void {
    const roomCode = this.roomId;
    if (!roomCode || !this.roomDocId || this.isAttached) return;
    this.isAttached = true;

    // 1. Canonical Firestore Path: doc(db, "tank_matches_v3", `room_${cleanRoomId}`)
    this.unsubActiveRoom = subscribeToTankMatchV3Room(roomCode, (data) => {
      this.applyFirestoreSnapshot(data);
    });

    // 2. Per-player Firestore Subcollection: collection(db, "tank_live_rooms", roomId, "players") keyed by uid
    this.unsubLivePlayers = subscribeToTankLivePlayers(roomCode, (livePlayers) => {
      let changed = false;
      livePlayers.forEach((raw) => {
        if (!raw || typeof raw !== 'object') return;
        const incomingRole: TankRole =
          raw.role === 'P1' || raw.slot === 'P1' || raw.seat === 'P1'
            ? 'P1'
            : raw.role === 'P2' || raw.slot === 'P2' || raw.seat === 'P2'
            ? 'P2'
            : 'P2';
        const rawUid = String(raw.uid || raw.playerKey || '').trim();
        if (!this.isSelfEntry(rawUid, rawUid, incomingRole)) {
          this.mergeRemoteRoleState(incomingRole, raw, rawUid);
          changed = true;
        }
      });
      if (changed) {
        this.emitSyncStats();
      }
    });

    // 3. Room metadata listener on jitgroup_games/{roomCode} for roster, rematch & round resets
    this.unsubRoomMeta = subscribeToTankBattleRoom(roomCode, ({ tankBattle, players }) => {
      if (Array.isArray(players) && players.length > 0) {
        this.expectedPlayersCount = Math.max(2, players.length);
        this.rosterPlayers = players;
        this.seedRosterPlayers(players);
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

    // 4. Open WebRTC DataChannel listener
    if (subscribeDataChannel) {
      this.unsubDataChannel = subscribeDataChannel((msg) => {
        this.handleDataChannelPacket(msg);
      });
    }

    // 5. Write local player state to Firestore every 65ms
    this.firestoreTimerId = window.setInterval(() => {
      this.broadcastLocalPlayerTick(false);
    }, 65);

    // 6. Emit Live Sync diagnostics every 200ms
    this.statsTimerId = window.setInterval(() => {
      this.emitSyncStats();
    }, 200);

    // Push initial pose right away on attach
    this.broadcastLocalPlayerTick(true);
  }

  public detach(): void {
    this.isAttached = false;
    if (this.unsubActiveRoom) {
      this.unsubActiveRoom();
      this.unsubActiveRoom = null;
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
    if (this.firestoreTimerId !== null) {
      window.clearInterval(this.firestoreTimerId);
      this.firestoreTimerId = null;
    }
    if (this.statsTimerId !== null) {
      window.clearInterval(this.statsTimerId);
      this.statsTimerId = null;
    }
    this.playerWriteInFlight = false;
    this.liveSubWriteInFlight = false;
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

    const localEntry = this.playersByKey[this.myPlayerKey];
    Object.keys(this.playersByKey).forEach((k) => {
      if (k !== this.myPlayerKey) {
        delete this.playersByKey[k];
      }
    });
    if (localEntry) {
      this.playersByKey[this.myPlayerKey] = localEntry;
    }
    if (this.isMultiplayer && this.rosterPlayers.length > 0) {
      this.seedRosterPlayers(
        this.rosterPlayers,
        countdownStartedAt ? countdownStartedAt + 6000 : Date.now() + 6000
      );
    }
    this.emitSyncStats();
  }

  public setLocalPlayerState(
    state: Omit<
      TankPlayerLiveEntry,
      'role' | 'renderX' | 'renderY' | 'renderAngle' | 'targetX' | 'targetY' | 'targetAngle'
    >
  ): void {
    this.playersByKey[this.myPlayerKey] = {
      ...state,
      playerKey: this.myPlayerKey,
      uid: state.uid || this.myUid || this.myPlayerKey,
      role: this.myRole,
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

  /**
   * 60fps WebRTC DataChannel MOVE frame broadcaster.
   */
  public broadcastDataChannelMoveFrame(force = false): void {
    if (!this.isMultiplayer || !this.roomDocId || this.isSpectator || this.finished) return;
    if (!this.sendDataChannel) return;
    const local = this.playersByKey[this.myPlayerKey];
    if (!local) return;

    const now = Date.now();
    if (!force && now - this.lastDcMoveSentAt < 15) return;
    this.lastDcMoveSentAt = now;

    this.sendDataChannel({
      type: 'MOVE',
      roomDocId: this.roomDocId,
      role: this.myRole,
      seat: this.myRole,
      playerKey: this.myPlayerKey,
      uid: local.uid || this.myUid || this.myPlayerKey,
      name: this.myDisplayName || local.name,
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
      color: this.myRole === 'P1' ? SOUTH_SPAWN.color : NORTH_SPAWN.color,
      spawnProtectionUntil: local.spawnProtectionUntil || 0,
      shieldUntil: local.shieldUntil || 0,
      rapidUntil: local.rapidUntil || 0,
      speedUntil: local.speedUntil || 0,
      ts: now,
    });
  }

  /**
   * 65ms Firestore slot write (`p1`/`p2` in `tank_matches_v3` AND `tank_live_rooms/{roomId}/players/{uid}`) + BroadcastChannel mirror.
   */
  public broadcastLocalPlayerTick(forceFirestore = false): void {
    if (!this.isMultiplayer || !this.roomId || !this.roomDocId || this.isSpectator || this.finished) {
      return;
    }
    const local = this.playersByKey[this.myPlayerKey];
    if (!local) return;

    const now = Date.now();
    local.updatedAt = now;

    const wireUid = local.uid || this.myUid || this.myPlayerKey;
    const wirePlayer = {
      role: this.myRole,
      slot: this.myRole,
      seat: this.myRole,
      playerKey: this.myPlayerKey,
      uid: wireUid,
      name: this.myDisplayName || local.name,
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
      team: 'south' as const,
      color: this.myRole === 'P1' ? SOUTH_SPAWN.color : NORTH_SPAWN.color,
      spawnProtectionUntil: local.spawnProtectionUntil || 0,
      shieldUntil: local.shieldUntil || 0,
      rapidUntil: local.rapidUntil || 0,
      speedUntil: local.speedUntil || 0,
      ts: now,
      updatedAt: now,
    };

    if (this.onFastSync) {
      this.onFastSync({
        players: { [this.myPlayerKey]: wirePlayer as any },
        byPlayerId: wireUid,
        updatedAt: now,
        ts: now,
      });
    }

    if (!this.playerWriteInFlight || forceFirestore) {
      this.playerWriteInFlight = true;
      void pushTankMatchV3SlotState(this.roomId, this.myRole, wirePlayer).finally(() => {
        this.playerWriteInFlight = false;
      });
    }

    if (!this.liveSubWriteInFlight || forceFirestore) {
      this.liveSubWriteInFlight = true;
      void pushTankLivePlayerState(this.roomId, this.myPlayerKey, wirePlayer).finally(() => {
        this.liveSubWriteInFlight = false;
      });
    }
  }

  public broadcastBotsState(params: {
    botShots: TankSyncedShot[];
    powerUps: TankSyncedPowerUp[];
    flagUnlocked: boolean;
    force?: boolean;
  }): void {
    if (!this.isMultiplayer || !this.roomId || !this.roomDocId || this.finished) return;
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
        roomDocId: this.roomDocId,
        bots: botsWire,
        botShots: params.botShots,
        powerUps: params.powerUps,
        flagUnlocked: params.flagUnlocked,
        updatedAt: now,
      });
    }

    if (!this.worldWriteInFlight || params.force) {
      this.worldWriteInFlight = true;
      void pushTankMatchV3WorldState(this.roomId, {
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
    if (!this.isMultiplayer || !this.roomId || !this.roomDocId) return;
    this.seenShots.add(shot.id);
    if (this.sendDataChannel) {
      this.sendDataChannel({
        type: 'SHOOT',
        roomDocId: this.roomDocId,
        role: this.myRole,
        bullet: shot,
      });
    }
    if (this.onFastSync) {
      this.onFastSync({
        bullets: { [shot.id]: shot },
        byPlayerId: this.myUid || this.myPlayerKey,
        updatedAt: Date.now(),
      });
    }
    void pushTankMatchV3Shot(this.roomId, shot);
  }

  public broadcastBrokenBrick(tileKey: string): void {
    this.brokenTiles[tileKey] = true;
    if (!this.isMultiplayer || !this.roomId || !this.roomDocId) return;
    if (this.sendDataChannel) {
      this.sendDataChannel({
        type: 'BRICK_EVENT',
        roomDocId: this.roomDocId,
        tileKey,
      });
    }
    void pushTankMatchV3WorldState(this.roomId, {
      destroyedBricks: { [tileKey]: true },
    });
  }

  public broadcastPowerUpClaim(powerUpId: string): void {
    this.claimedPowerUps[powerUpId] = this.myRole;
    this.powerUps = this.powerUps.filter((p) => p.id !== powerUpId);
    if (!this.isMultiplayer || !this.roomId || !this.roomDocId) return;
    if (this.sendDataChannel) {
      this.sendDataChannel({
        type: 'POWERUP_CLAIM',
        roomDocId: this.roomDocId,
        powerUpId,
        byKey: this.myRole,
      });
    }
    void pushTankMatchV3WorldState(this.roomId, {
      claimedPowerUps: { [powerUpId]: this.myRole },
    });
  }

  public broadcastBotHit(hitKey: string, dmg: number): void {
    this.botHits[hitKey] = dmg;
    if (!this.isMultiplayer || !this.roomId || !this.roomDocId) return;
    if (this.sendDataChannel) {
      this.sendDataChannel({
        type: 'BOT_HIT',
        roomDocId: this.roomDocId,
        hitKey,
        dmg,
      });
    }
    void pushTankMatchV3WorldState(this.roomId, {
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
    if (!this.isMultiplayer || !this.roomId || !this.roomDocId) return;

    if (this.sendDataChannel) {
      this.sendDataChannel({
        type: 'MATCH_END',
        roomDocId: this.roomDocId,
        winnerId,
        winnerName,
        matchRewardClaimedBy: this.matchRewardClaimedBy,
      });
    }

    void pushTankMatchV3WorldState(this.roomId, {
      finished: true,
      winnerId,
      winnerName,
      flagUnlocked: this.flagUnlocked,
      ...(claimReward ? { matchRewardClaimedBy: { [this.myPlayerKey]: true } } : {}),
    });

    void pushFirestoreTankSlice(this.roomId, {
      actorId: this.myUid || this.myPlayerKey,
      winnerId,
      winnerName,
      finished: true,
      matchRewardClaimed: claimReward,
    });
  }

  public mergeExternalFastSync(slice: TankBattleSyncedState | null | undefined): void {
    if (!slice || typeof slice !== 'object' || !this.isMultiplayer) return;
    if (slice.players && typeof slice.players === 'object') {
      Object.entries(slice.players).forEach(([key, p]: [string, any]) => {
        if (!p || typeof p !== 'object') return;
        const role: TankRole =
          p.role === 'P1' || p.slot === 'P1' || p.seat === 'P1' || key === 'P1' ? 'P1' : 'P2';
        const pUid = String(p.uid || p.id || key || '');
        if (!this.isSelfEntry(pUid, pUid, role)) {
          this.mergeRemoteRoleState(role, p, pUid);
        }
      });
      this.emitSyncStats();
    }
    if (slice.bullets && typeof slice.bullets === 'object') {
      Object.values(slice.bullets).forEach((s) => {
        const isOwnShot =
          s.ownerId === this.myPlayerKey ||
          (s.ownerUid && this.myUid && isSameUserId(s.ownerUid, this.myUid) && s.ownerId === this.myPlayerKey);
        if (s?.id && !this.seenShots.has(s.id) && !isOwnShot) {
          this.seenShots.add(s.id);
          this.callbacks.onRemoteShot?.(s);
        }
      });
    }
  }

  private handleDataChannelPacket(msg: any): void {
    if (!msg || typeof msg !== 'object') return;
    if (msg.roomDocId && msg.roomDocId !== this.roomDocId) return;
    if (msg.roomId && getTankMatchV3DocId(String(msg.roomId)) !== this.roomDocId) return;

    switch (msg.type) {
      case 'MOVE': {
        const incomingRole: TankRole | null =
          msg.role === 'P1' || msg.role === 'P2'
            ? msg.role
            : msg.seat === 'P1' || msg.seat === 'P2'
            ? msg.seat
            : null;
        const incomingUid = String(msg.uid || msg.playerKey || '');
        if (incomingRole && !this.isSelfEntry(incomingUid, incomingUid, incomingRole)) {
          this.mergeRemoteRoleState(incomingRole, msg, incomingUid);
          this.emitSyncStats();
        }
        break;
      }
      case 'PLAYER_STATE': {
        const rawP = msg.player;
        const incomingRole: TankRole | null =
          rawP?.role === 'P1' || rawP?.slot === 'P1' || rawP?.seat === 'P1'
            ? 'P1'
            : rawP?.role === 'P2' || rawP?.slot === 'P2' || rawP?.seat === 'P2'
            ? 'P2'
            : null;
        const incomingUid = String(rawP?.uid || rawP?.playerKey || '');
        if (incomingRole && rawP && !this.isSelfEntry(incomingUid, incomingUid, incomingRole)) {
          this.mergeRemoteRoleState(incomingRole, rawP, incomingUid);
          this.emitSyncStats();
        }
        break;
      }
      case 'SHOOT': {
        const bullet = msg.bullet as TankSyncedShot | undefined;
        if (bullet?.id && !this.seenShots.has(bullet.id)) {
          this.seenShots.add(bullet.id);
          this.callbacks.onRemoteShot?.(bullet);
        }
        break;
      }
      case 'SHOT_EVENT':
        if (msg.shot?.id && !this.seenShots.has(msg.shot.id)) {
          this.seenShots.add(msg.shot.id);
          this.callbacks.onRemoteShot?.(msg.shot);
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
          if (firstTime && byKey !== this.myRole) {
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

    const p1Raw = data.p1 || data.p1_state;
    const p2Raw = data.p2 || data.p2_state;
    if (p1Raw && typeof p1Raw === 'object' && this.myRole !== 'P1') {
      this.mergeRemoteRoleState('P1', p1Raw, String(p1Raw.uid || p1Raw.playerKey || this.rosterPlayers[0]?.id || 'P1'));
    }
    if (p2Raw && typeof p2Raw === 'object' && this.myRole !== 'P2') {
      this.mergeRemoteRoleState('P2', p2Raw, String(p2Raw.uid || p2Raw.playerKey || this.rosterPlayers[1]?.id || 'P2'));
    }
    this.emitSyncStats();

    if (data.bots && typeof data.bots === 'object') {
      this.mergeBotsPayload(data.bots, Number(data.updatedAt || Date.now()));
    }

    if (Array.isArray(data.botShots)) {
      data.botShots.forEach((s: TankSyncedShot) => {
        if (s?.id && !this.seenShots.has(s.id) && Math.abs(Date.now() - (s.createdAtMs || 0)) < 5000) {
          this.seenShots.add(s.id);
          this.callbacks.onRemoteShot?.(s);
        }
      });
    }

    if (Array.isArray(data.recentShots)) {
      data.recentShots.forEach((s: TankSyncedShot) => {
        const isOwnShot = s.ownerId === this.myPlayerKey || (this.myRole === s.ownerId);
        if (
          s?.id &&
          !this.seenShots.has(s.id) &&
          !isOwnShot &&
          Math.abs(Date.now() - (s.createdAtMs || 0)) < 5500
        ) {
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
        if (!already && String(byKey) !== this.myRole) {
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

  private mergeRemoteRoleState(role: TankRole, raw: any, explicitUid?: string): void {
    if (!raw || typeof raw !== 'object' || role === this.myRole) return;

    const uid = String(raw.uid || explicitUid || role).trim();
    const key = this.resolveEntryKey(uid, role);
    if (key === this.myPlayerKey) return;

    const incomingRemoteTs = Number(raw.ts ?? raw.updatedAt ?? raw.updatedAtMs ?? 0);
    const localNow = Date.now();
    const existing = this.playersByKey[key];

    // Monotonic check against sender's clock (ignore stale out-of-order packets from same session)
    if (
      existing &&
      typeof existing.remoteTs === 'number' &&
      existing.remoteTs > 0 &&
      incomingRemoteTs > 0 &&
      incomingRemoteTs < existing.remoteTs &&
      existing.remoteTs - incomingRemoteTs < 30000
    ) {
      return;
    }

    const defaultSpawn = role === 'P1' ? SOUTH_SPAWN : NORTH_SPAWN;
    const x = Number(raw.x ?? existing?.x ?? defaultSpawn.x);
    const y = Number(raw.y ?? existing?.y ?? defaultSpawn.y);
    const angle = Number(raw.angle ?? existing?.angle ?? defaultSpawn.angle);
    const turretAngle = Number(raw.turretAngle ?? angle);
    const snap = !existing || Math.hypot(x - existing.renderX, y - existing.renderY) > 280;

    this.playersByKey[key] = {
      playerKey: key,
      role,
      uid,
      name: String(raw.name || existing?.name || (role === 'P1' ? 'Player 1' : 'Player 2')),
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
      team: 'south',
      color: defaultSpawn.color,
      spawnProtectionUntil: Number(raw.spawnProtectionUntil ?? existing?.spawnProtectionUntil ?? 0),
      shieldUntil: Number(raw.shieldUntil ?? existing?.shieldUntil ?? 0),
      rapidUntil: Number(raw.rapidUntil ?? existing?.rapidUntil ?? 0),
      speedUntil: Number(raw.speedUntil ?? existing?.speedUntil ?? 0),
      remoteTs: incomingRemoteTs,
      updatedAt: localNow,
    };
  }

  private mergeBotsPayload(rawBots: any, stamp: number): void {
    const entries: any[] = Array.isArray(rawBots)
      ? rawBots
      : rawBots && typeof rawBots === 'object'
      ? Object.values(rawBots)
      : [];
    if (entries.length === 0) return;

    const localNow = Date.now();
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
        updatedAt: localNow || Number(b.updatedAt ?? stamp),
      };
    });
  }

  public getLiveSyncStats(): TankLiveSyncStats {
    const cutoff = Date.now() - TANK_ACTIVE_WINDOW_MS;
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

  const subscribeDcRef = useRef(options.subscribeDataChannel);
  subscribeDcRef.current = options.subscribeDataChannel;

  const playersByKeyRef = useRef<Record<string, TankPlayerLiveEntry>>(engineRef.current.playersByKey);
  const botsByKeyRef = useRef<Record<string, TankBotLiveEntry>>(engineRef.current.botsByKey);

  engineRef.current.configure(options);
  playersByKeyRef.current = engineRef.current.playersByKey;
  botsByKeyRef.current = engineRef.current.botsByKey;

  useEffect(() => {
    const engine = engineRef.current;
    engine?.syncLifecycle(subscribeDcRef.current);
    return () => {
      engine?.detach();
    };
  }, [options.roomId, options.isMultiplayer, options.myRole, options.myPlayerKey]);

  return {
    engine: engineRef.current,
    playersByKey: playersByKeyRef,
    botsByKey: botsByKeyRef,
  };
}
