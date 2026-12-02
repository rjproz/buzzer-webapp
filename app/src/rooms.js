import crypto from 'node:crypto';
import { correctedClick } from './time.js';

export const CODE_LENGTH = 6;
export const MAX_PLAYERS = 100;
export const MAX_ROOMS = 500;
export const PLAYER_GRACE_MS = 5 * 60 * 1000;
export const HOST_GRACE_MS = 30 * 60 * 1000;
export const MAX_NAME_LENGTH = 24;

export class AppError extends Error {
  constructor(code, message, { fatal = false } = {}) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.fatal = fatal;
  }
}

export function randomId() {
  return crypto.randomBytes(32).toString('base64url');
}

/**
 * Room codes are exactly six digits. The host chooses the code, players use
 * it to join. Leading zeroes are preserved.
 */
export function normalizeCode(code) {
  return String(code ?? '')
    .replace(/\D/g, '')
    .slice(0, CODE_LENGTH);
}

export function isValidCode(code) {
  return /^\d{6}$/.test(String(code ?? ''));
}

export function sanitizeName(name) {
  return String(name ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NAME_LENGTH);
}

export class Room {
  constructor(code, hostClientId, now = Date.now()) {
    this.code = code;
    this.hostClientId = hostClientId;
    this.hostConnected = true;
    this.hostLastSeen = now;
    this.createdAt = now;
    this.lastActivity = now;
    this.ended = false;

    this.roundId = 0;
    this.locked = true;

    this.players = new Map();
    this.playersByClient = new Map();
    this.buzzes = [];

    // Number of live sockets currently bound to this room. Used for TTLs.
    this.connections = 0;
  }

  touch(now = Date.now()) {
    this.lastActivity = now;
  }

  attach(now = Date.now()) {
    this.connections += 1;
    this.touch(now);
  }

  detach(now = Date.now()) {
    this.connections = Math.max(0, this.connections - 1);
    this.touch(now);
  }

  isHost(clientId) {
    return Boolean(clientId) && this.hostClientId === clientId;
  }

  uniqueName(name, excludePlayerId = null) {
    const base = name || 'Player';
    const taken = new Set(
      [...this.players.values()]
        .filter((player) => player.id !== excludePlayerId)
        .map((player) => player.name.toLowerCase())
    );
    if (!taken.has(base.toLowerCase())) return base;

    for (let n = 2; n < 1000; n += 1) {
      const candidate = `${base} (${n})`;
      if (!taken.has(candidate.toLowerCase())) return candidate;
    }
    return `${base} (${crypto.randomInt(1000, 9999)})`;
  }

  /**
   * Join or resume a player using the cookie as the sole identity within a
   * room. One browser = one player seat per room. The typed name is a display
   * name and is updated on the existing seat when the same browser rejoins
   * with a different name.
   */
  join(name, clientId, now = Date.now()) {
    if (this.ended) throw new AppError('session-ended', 'This session has ended.', { fatal: true });
    if (!clientId) throw new AppError('no-cookie', 'Cookies are required to join.', { fatal: true });

    const cleanName = sanitizeName(name);
    if (!cleanName) {
      throw new AppError('invalid-name', 'Enter a name with at least one character.', { fatal: true });
    }

    const existingId = this.playersByClient.get(clientId);
    if (existingId) {
      const player = this.players.get(existingId);
      if (player) {
        player.connected = true;
        player.lastSeen = now;
        player.name = this.uniqueName(cleanName, player.id);
        for (const buzz of this.buzzes) {
          if (buzz.playerId === player.id) buzz.name = player.name;
        }
        this.touch(now);
        return { player, resumed: true };
      }
      this.playersByClient.delete(clientId);
    }

    if (this.players.size >= MAX_PLAYERS) {
      throw new AppError('session-full', 'This session is full.', { fatal: true });
    }

    const player = {
      id: crypto.randomBytes(8).toString('base64url'),
      clientId,
      name: this.uniqueName(cleanName),
      connected: true,
      joinedAt: now,
      lastSeen: now
    };

    this.players.set(player.id, player);
    this.playersByClient.set(clientId, player.id);
    this.touch(now);

    return { player, resumed: false };
  }

  resumePlayer(clientId, now = Date.now()) {
    if (!clientId) return null;
    const playerId = this.playersByClient.get(clientId);
    if (!playerId) return null;
    const player = this.players.get(playerId);
    if (!player) {
      this.playersByClient.delete(clientId);
      return null;
    }
    player.connected = true;
    player.lastSeen = now;
    this.touch(now);
    return player;
  }

  removePlayer(playerId) {
    const player = this.players.get(playerId);
    if (!player) return null;
    this.players.delete(playerId);
    if (player.clientId && this.playersByClient.get(player.clientId) === playerId) {
      this.playersByClient.delete(player.clientId);
    }
    this.buzzes = this.buzzes.filter((buzz) => buzz.playerId !== playerId);
    this.touch();
    return player;
  }

  markPlayerDisconnected(playerId, now = Date.now()) {
    const player = this.players.get(playerId);
    if (!player) return;
    player.connected = false;
    player.lastSeen = now;
    this.touch(now);
  }

  newRound(now = Date.now()) {
    this.roundId += 1;
    this.buzzes = [];
    this.locked = true;
    this.touch(now);
    return this.roundId;
  }

  unlock(now = Date.now()) {
    this.locked = false;
    this.touch(now);
  }

  lock(now = Date.now()) {
    this.locked = true;
    this.touch(now);
  }

  hasBuzzed(playerId) {
    return this.buzzes.some((buzz) => buzz.playerId === playerId);
  }

  addBuzz(player, { clickAt, tz, offset, roundId, now = Date.now() }) {
    if (this.locked) {
      return { ok: false, reason: 'locked' };
    }
    if (roundId !== undefined && Number(roundId) !== this.roundId) {
      return { ok: false, reason: 'stale-round' };
    }
    if (this.hasBuzzed(player.id)) {
      return { ok: false, reason: 'already-buzzed' };
    }

    const corrected = correctedClick({ clickAt, offset });
    if (!corrected) {
      return { ok: false, reason: 'clock-syncing' };
    }

    const { clickServer } = corrected;
    const buzz = {
      playerId: player.id,
      name: player.name,
      clickServer,
      receivedAt: now,
      tz: tz || 'UTC'
    };

    this.buzzes.push(buzz);
    this.sortBuzzes();
    player.lastSeen = now;
    this.touch(now);

    const firstClick = this.buzzes[0].clickServer;
    return {
      ok: true,
      buzz,
      rank: this.buzzes.indexOf(buzz) + 1,
      sinceFirstMs: Math.max(0, clickServer - firstClick)
    };
  }

  sortBuzzes() {
    // Strictly local click time. Arrival time never decides the order.
    // Exact ties are deterministic by player id.
    this.buzzes.sort(
      (a, b) => a.clickServer - b.clickServer || a.playerId.localeCompare(b.playerId)
    );
  }

  ranking() {
    this.sortBuzzes();
    const firstClick = this.buzzes[0]?.clickServer ?? null;
    return this.buzzes.map((buzz, index) => ({
      ...buzz,
      rank: index + 1,
      sinceFirstMs:
        firstClick === null ? 0 : Math.max(0, buzz.clickServer - firstClick)
    }));
  }

  prunePlayers(now = Date.now(), graceMs = PLAYER_GRACE_MS) {
    const removed = [];
    for (const player of this.players.values()) {
      if (!player.connected && now - player.lastSeen > graceMs) {
        removed.push(player);
      }
    }
    for (const player of removed) this.removePlayer(player.id);
    return removed;
  }

  snapshot(now = Date.now()) {
    return {
      code: this.code,
      locked: this.locked,
      roundId: this.roundId,
      hostConnected: this.hostConnected,
      players: [...this.players.values()].map((player) => ({
        id: player.id,
        name: player.name,
        connected: player.connected,
        joinedAt: player.joinedAt
      })),
      buzzes: this.ranking(),
      serverTime: now
    };
  }
}

export class RoomStore {
  constructor({ maxRooms = MAX_ROOMS } = {}) {
    this.maxRooms = maxRooms;
    this.rooms = new Map();
  }

  /**
   * Create a room with a host-chosen code, or resume it when the same cookie
   * is already the host. The cookie — not a token — is the host identity.
   */
  hosted(code, clientId, now = Date.now()) {
    const normalized = normalizeCode(code);
    if (!isValidCode(normalized)) {
      throw new AppError('invalid-code', 'Room codes must be exactly 6 digits.', { fatal: true });
    }

    const existing = this.rooms.get(normalized);
    if (existing) {
      if (existing.ended) throw new AppError('session-ended', 'This session ended.', { fatal: true });
      if (!existing.isHost(clientId)) {
        throw new AppError(
          'code-taken',
          'That room code is already hosted by someone else. Pick another code.',
          { fatal: true }
        );
      }
      existing.hostConnected = true;
      existing.hostLastSeen = now;
      existing.touch(now);
      return { room: existing, created: false };
    }

    if (this.rooms.size >= this.maxRooms) {
      throw new AppError('server-full', 'The server is at capacity. Try again shortly.', {
        fatal: true
      });
    }

    const room = new Room(normalized, clientId, now);
    this.rooms.set(normalized, room);
    return { room, created: true };
  }

  get(code) {
    return this.rooms.get(normalizeCode(code));
  }

  delete(code) {
    const normalized = normalizeCode(code);
    const room = this.rooms.get(normalized);
    if (room) {
      room.ended = true;
      this.rooms.delete(normalized);
    }
    return room ?? null;
  }

  sweep(now = Date.now(), options = {}) {
    const { playerGraceMs = PLAYER_GRACE_MS, hostGraceMs = HOST_GRACE_MS } = options;

    const removed = [];
    const changed = [];

    for (const room of [...this.rooms.values()]) {
      const removedPlayers = room.prunePlayers(now, playerGraceMs);
      if (removedPlayers.length > 0) changed.push(room);

      // Only host absence expires a room. Players may still be connected.
      const hostExpired = !room.hostConnected && now - room.hostLastSeen > hostGraceMs;

      if (hostExpired) {
        room.ended = true;
        this.rooms.delete(room.code);
        removed.push(room);
      }
    }

    return { removed, changed };
  }

  get size() {
    return this.rooms.size;
  }
}
