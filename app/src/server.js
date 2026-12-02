import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';

import {
  AppError,
  RoomStore,
  isValidCode,
  normalizeCode,
  randomId
} from './rooms.js';
import { addClockSample, bestClock, clockSample } from './time.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PUBLIC_DIR = path.resolve(MODULE_DIR, '..', 'public');
const MAX_MESSAGE_BYTES = 16 * 1024;
const COOKIE_NAME = 'buzzer_uid';
const COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

const MIME_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.webmanifest', 'application/manifest+json; charset=utf-8'],
  ['.xml', 'application/xml; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.ico', 'image/x-icon'],
  ['.txt', 'text/plain; charset=utf-8']
]);

const BASE_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer'
};

function cspHeader(nonce = null) {
  const scriptSrc = nonce
    ? `script-src 'self' 'nonce-${nonce}'`
    : "script-src 'self'";
  return `default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; style-src 'self'; ${scriptSrc}; base-uri 'self'; form-action 'self'`;
}

function securityHeaders(nonce = null) {
  return {
    ...BASE_SECURITY_HEADERS,
    'Content-Security-Policy': cspHeader(nonce)
  };
}

const HTML_ESCAPES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
};

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => HTML_ESCAPES[character]);
}

function escapeXml(value) {
  return escapeHtml(value);
}

function normalizeBasePath(value) {
  if (value === undefined || value === null) return null;

  let raw = String(value).trim();
  if (!raw) return null;
  if (raw.includes('://') || raw.includes('?') || raw.includes('#')) return null;

  if (!raw.startsWith('/')) {
    const firstSegment = raw.split('/')[0];
    if (firstSegment.includes('.')) return null;
    raw = `/${raw}`;
  }

  raw = raw.replace(/^\/+/, '/');
  let normalized = path.posix.normalize(raw);
  if (!normalized.startsWith('/')) normalized = `/${normalized}`;
  if (!normalized.endsWith('/')) normalized += '/';
  return normalized;
}

function basePathFromPathname(pathname) {
  if (pathname.endsWith('.html')) {
    return pathname.slice(0, pathname.lastIndexOf('/') + 1) || '/';
  }
  if (pathname.endsWith('/')) return pathname || '/';
  const separator = pathname.lastIndexOf('/');
  return separator <= 0 ? '/' : pathname.slice(0, separator + 1);
}

function requestOrigin(req) {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  const protocol =
    forwardedProto === 'https' || forwardedProto === 'http'
      ? forwardedProto
      : req.socket.encrypted
        ? 'https'
        : 'http';

  const forwardedHost = String(req.headers['x-forwarded-host'] || '')
    .split(',')[0]
    .trim();
  const host = forwardedHost || req.headers.host || 'localhost';

  try {
    return new URL(`${protocol}://${host}`).origin;
  } catch {
    return `${protocol}://localhost`;
  }
}

/**
 * Build the externally visible base URL for SEO tags and assets. The domain
 * comes from the request; the base path comes from BASE_PATH, X-Forwarded-
 * Prefix, or the request path, in that order.
 */
function baseUrlForRequest(req, pathname, configuredBasePath = null) {
  const origin = requestOrigin(req);
  let basePath = configuredBasePath;
  let locked = Boolean(configuredBasePath);

  if (!basePath) {
    const forwardedPrefix = String(req.headers['x-forwarded-prefix'] || '')
      .split(',')[0]
      .trim();

    if (forwardedPrefix) {
      const normalizedPrefix = normalizeBasePath(forwardedPrefix);
      if (normalizedPrefix) {
        basePath = normalizedPrefix;
        locked = true;
      }
    }
  }

  if (!basePath) basePath = basePathFromPathname(pathname);

  return {
    origin,
    basePath,
    locked,
    siteUrl: `${origin}${basePath}`
  };
}

function serveIndex(req, res, pathname, template, configuredBasePath) {
  if (!template) {
    res.writeHead(500, {
      ...securityHeaders(),
      'Content-Type': 'text/plain; charset=utf-8'
    });
    res.end('index.html unavailable');
    return;
  }

  const base = baseUrlForRequest(req, pathname, configuredBasePath);
  const siteUrl = base.siteUrl;
  const nonce = crypto.randomBytes(16).toString('base64url');

  let hasCode = false;
  try {
    hasCode = new URL(req.url, 'http://localhost').searchParams.has('code');
  } catch {
    hasCode = false;
  }

  const robotsContent = hasCode
    ? 'noindex, nofollow'
    : 'index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1';

  const html = template
    .replaceAll('__BASE_HREF__', escapeHtml(siteUrl))
    .replaceAll('__BASE_LOCKED__', base.locked ? '1' : '0')
    .replaceAll('__SITE_URL_JSON__', JSON.stringify(siteUrl).slice(1, -1))
    .replaceAll('__SITE_URL__', escapeHtml(siteUrl))
    .replaceAll('__CSP_NONCE__', nonce)
    .replaceAll('__ROBOTS_CONTENT__', robotsContent);

  const headers = {
    ...securityHeaders(nonce),
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store',
    ...(hasCode ? { 'X-Robots-Tag': 'noindex, nofollow' } : {})
  };

  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : html);
}

function serveRobots(req, res, pathname, configuredBasePath) {
  const siteUrl = baseUrlForRequest(req, pathname, configuredBasePath).siteUrl;
  const body = `User-agent: *
Allow: /
Disallow: /*?code=

Sitemap: ${siteUrl}sitemap.xml
`;

  res.writeHead(200, {
    ...securityHeaders(),
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

function serveSitemap(req, res, pathname, configuredBasePath) {
  const siteUrl = baseUrlForRequest(req, pathname, configuredBasePath).siteUrl;
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>${escapeXml(siteUrl)}</loc>
    <changefreq>monthly</changefreq>
    <priority>1.0</priority>
  </url>
</urlset>
`;

  res.writeHead(200, {
    ...securityHeaders(),
    'Content-Type': 'application/xml; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

function pathnameOf(requestUrl) {
  try {
    return decodeURIComponent(new URL(requestUrl, 'http://localhost').pathname);
  } catch {
    return null;
  }
}

function parseCookies(header) {
  const cookies = new Map();
  if (!header) return cookies;
  for (const part of String(header).split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    const key = part.slice(0, separator).trim();
    let value = part.slice(separator + 1).trim();
    try {
      value = decodeURIComponent(value);
    } catch {
      // Keep the raw value.
    }
    if (key) cookies.set(key, value);
  }
  return cookies;
}

function clientIdFromRequest(req) {
  const value = parseCookies(req.headers.cookie).get(COOKIE_NAME);
  if (!value) return null;
  return /^[A-Za-z0-9_-]{16,100}$/.test(value) ? value : null;
}

function cookieFor(req, clientId) {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  const secure = Boolean(req.socket.encrypted) || forwardedProto === 'https';
  return `${COOKIE_NAME}=${clientId}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${COOKIE_MAX_AGE}${
    secure ? '; Secure' : ''
  }`;
}

function ensureClientCookie(req, res) {
  const existing = clientIdFromRequest(req);
  if (existing) return existing;
  const clientId = randomId();
  res.setHeader('Set-Cookie', cookieFor(req, clientId));
  return clientId;
}

/**
 * Resolve a request path to a file inside publicDir.
 *
 * It first tries the exact path. If that file does not exist it retries with
 * leading path segments stripped, which makes the app work when it is
 * reverse-proxied under a prefix that is not rewritten (e.g. /buzzer/).
 * Extension-less unknown paths fall back to index.html.
 */
function resolveStaticFile(publicDir, pathname) {
  const normalized = path.posix.normalize(pathname === '/' ? '/index.html' : pathname);
  const parts = normalized.split('/').filter(Boolean);
  const candidates = [normalized];

  for (let i = 1; i < parts.length; i += 1) {
    candidates.push(`/${parts.slice(i).join('/')}`);
  }

  for (const candidate of candidates) {
    const file = path.resolve(publicDir, `.${candidate}`);
    if (file !== publicDir && !file.startsWith(publicDir + path.sep)) continue;
    try {
      if (fs.statSync(file).isFile()) return file;
    } catch {
      // Try the next candidate.
    }
  }

  if (!path.extname(normalized)) {
    const index = path.join(publicDir, 'index.html');
    try {
      if (fs.statSync(index).isFile()) return index;
    } catch {
      // No SPA fallback available.
    }
  }

  return null;
}

function serveFile(req, res, file) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    res.writeHead(404, { ...securityHeaders(), 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }

  const extension = path.extname(file).toLowerCase();
  const headers = {
    ...securityHeaders(),
    'Content-Type': MIME_TYPES.get(extension) || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': 'no-store'
  };

  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  const stream = fs.createReadStream(file);
  stream.on('error', () => {
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Read error');
  });
  stream.pipe(res);
}

function send(ws, payload) {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // The socket is going away; the close handler will clean up.
  }
}

function sendRaw(ws, raw) {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(raw);
  } catch {
    // Ignore.
  }
}

function welcomeMessage(room, role, playerId, now) {
  return {
    type: 'welcome',
    protocol: 1,
    role,
    code: room.code,
    playerId,
    state: room.snapshot(now),
    serverTime: now
  };
}

/**
 * WebSocket handshakes are not protected by the same-origin policy and browsers
 * attach cookies to cross-origin WebSocket requests. Reject origins that do not
 * match the request host by default. This still works with any hostname, port,
 * tunnel, or reverse proxy because the comparison is dynamic.
 */
function originAllowed(req, origin, allowedOrigins) {
  if (!origin) return true; // Non-browser client.
  if (allowedOrigins.length > 0) return allowedOrigins.includes(origin);

  try {
    const originHost = new URL(origin).host;
    const forwarded = String(req.headers['x-forwarded-host'] || '')
      .split(',')[0]
      .trim();
    const requestHost = forwarded || req.headers.host;
    if (!requestHost) return false;
    return originHost.replace(/:(80|443)$/, '') === requestHost.replace(/:(80|443)$/, '');
  } catch {
    return false;
  }
}

export function createApp({ publicDir = DEFAULT_PUBLIC_DIR, basePath = process.env.BASE_PATH } = {}) {
  const store = new RoomStore();
  const joinAttempts = new Map();
  const configuredBasePath = normalizeBasePath(basePath);
  if (basePath && !configuredBasePath) {
    console.warn('Ignoring invalid BASE_PATH; expected a path such as /buzzerapp');
  }
  let indexTemplate = '';
  try {
    indexTemplate = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  } catch {
    indexTemplate = '';
  }
  const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  const allowAnyOrigin = ['1', 'true', 'yes'].includes(
    String(process.env.ALLOW_ANY_ORIGIN || '').toLowerCase()
  );
  const configuredWsPath = (process.env.WS_PATH || '').trim();
  const wsPath = configuredWsPath
    ? configuredWsPath.startsWith('/')
      ? configuredWsPath
      : `/${configuredWsPath}`
    : '';

  const server = http.createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { ...securityHeaders(), Allow: 'GET, HEAD' });
      res.end();
      return;
    }

    const pathname = pathnameOf(req.url);
    if (pathname === null) {
      res.writeHead(400, { ...securityHeaders(), 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad request');
      return;
    }

    if (pathname === '/healthz') {
      const body = JSON.stringify({
        ok: true,
        rooms: store.size,
        uptimeSeconds: Math.round(process.uptime())
      });
      res.writeHead(200, {
        ...securityHeaders(),
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store'
      });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }

    // Issue the identity cookie exactly once per browser.
    ensureClientCookie(req, res);

    const baseName = path.posix.basename(pathname);
    if (baseName === 'robots.txt') {
      serveRobots(req, res, pathname, configuredBasePath);
      return;
    }
    if (baseName === 'sitemap.xml') {
      serveSitemap(req, res, pathname, configuredBasePath);
      return;
    }

    // Keep relative asset URLs correct when the app is mounted at /something.
    if (pathname !== '/' && !pathname.endsWith('/') && !path.extname(pathname)) {
      const suffix = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
      res.writeHead(308, {
        ...securityHeaders(),
        Location: `${pathname}/${suffix}`
      });
      res.end();
      return;
    }

    const file = resolveStaticFile(publicDir, pathname);
    if (!file) {
      res.writeHead(404, { ...securityHeaders(), 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }

    if (path.extname(file).toLowerCase() === '.html') {
      serveIndex(req, res, pathname, indexTemplate, configuredBasePath);
      return;
    }

    serveFile(req, res, file);
  });

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_MESSAGE_BYTES,
    perMessageDeflate: false,
    clientTracking: true
  });

  server.on('upgrade', (req, socket, head) => {
    const pathname = pathnameOf(req.url);
    if (pathname === null) {
      socket.destroy();
      return;
    }

    if (wsPath && pathname !== wsPath && !pathname.endsWith(wsPath)) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const origin = req.headers.origin;
    if (!allowAnyOrigin && !originAllowed(req, origin, allowedOrigins)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    // Browsers always load the page first, which sets the HttpOnly cookie.
    // The guest fallback keeps non-browser WebSocket clients working, but
    // such a client cannot resume across reconnects unless it stores cookies.
    const clientId = clientIdFromRequest(req) || `guest_${randomId()}`;

    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req, clientId));
  });

  function broadcastState(room) {
    if (room.ended) return;
    const raw = JSON.stringify({ type: 'state', ...room.snapshot(Date.now()) });
    for (const client of wss.clients) {
      if (client.meta?.roomCode === room.code) sendRaw(client, raw);
    }
  }

  function requireRoom(ws) {
    if (!ws.meta.roomCode) {
      throw new AppError('not-joined', 'Join a session first.', { fatal: true });
    }
    const room = store.get(ws.meta.roomCode);
    if (!room || room.ended) {
      throw new AppError('session-ended', 'This session has ended.', { fatal: true });
    }
    return room;
  }

  function requireHost(ws, room) {
    if (ws.meta.role !== 'host') {
      throw new AppError('not-host', 'Only the host can do that.');
    }
    return room;
  }

  function bindSocket(ws, room, role, playerId, now) {
    if (ws.meta.roomCode) {
      throw new AppError('already-in-room', 'This connection is already in a session.', {
        fatal: true
      });
    }
    ws.meta.role = role;
    ws.meta.roomCode = room.code;
    ws.meta.playerId = playerId;
    room.attach(now);

    if (role === 'host') {
      room.hostConnected = true;
      room.hostLastSeen = now;
    } else if (playerId) {
      const player = room.players.get(playerId);
      if (player) {
        player.connected = true;
        player.lastSeen = now;
      }
    }
  }

  function supersede(roomCode, role, playerId, keep) {
    for (const client of wss.clients) {
      if (client === keep) continue;
      if (client.meta?.roomCode !== roomCode || client.meta.role !== role) continue;
      if (role === 'player' && client.meta.playerId !== playerId) continue;

      client.meta.superseded = true;
      send(client, {
        type: 'superseded',
        message: 'This session was opened in another tab or device.'
      });
      try {
        client.close(4001, 'superseded');
      } catch {
        client.terminate();
      }
    }
  }

  function checkAuthRate(ws) {
    const now = Date.now();
    const key = ws.meta.ip || 'unknown';
    let entry = joinAttempts.get(key);
    if (!entry || now > entry.reset) {
      entry = { count: 0, reset: now + 60_000 };
      joinAttempts.set(key, entry);
    }
    entry.count += 1;
    if (entry.count > 300) {
      throw new AppError('rate-limited', 'Too many attempts. Wait a minute.', { fatal: true });
    }
  }

  function handleHost(ws, message) {
    if (ws.meta.roomCode) {
      throw new AppError('already-in-room', 'This connection is already in a session.', {
        fatal: true
      });
    }
    checkAuthRate(ws);

    const code = normalizeCode(message.code);
    if (!isValidCode(code)) {
      throw new AppError('invalid-code', 'Room codes must be exactly 6 digits.', { fatal: true });
    }

    const now = Date.now();
    const { room } = store.hosted(code, ws.meta.clientId, now);

    supersede(room.code, 'host', null, ws);
    bindSocket(ws, room, 'host', null, now);
    send(ws, welcomeMessage(room, 'host', null, now));
    broadcastState(room);
  }

  function handleJoin(ws, message) {
    if (ws.meta.roomCode) {
      throw new AppError('already-in-room', 'This connection is already in a session.', {
        fatal: true
      });
    }
    checkAuthRate(ws);

    const code = normalizeCode(message.code);
    if (!isValidCode(code)) {
      throw new AppError('invalid-code', 'Room codes must be exactly 6 digits.', { fatal: true });
    }

    const room = store.get(code);
    if (!room || room.ended) {
      throw new AppError('room-not-found', 'No room with that code exists.', { fatal: true });
    }

    const now = Date.now();
    const { player } = room.join(message.name, ws.meta.clientId, now);

    supersede(room.code, 'player', player.id, ws);
    bindSocket(ws, room, 'player', player.id, now);
    send(ws, welcomeMessage(room, 'player', player.id, now));
    broadcastState(room);
  }

  function handleResume(ws, message) {
    if (ws.meta.roomCode) {
      throw new AppError('already-in-room', 'This connection is already in a session.', {
        fatal: true
      });
    }
    checkAuthRate(ws);

    const code = normalizeCode(message.code);
    if (!isValidCode(code)) {
      throw new AppError('invalid-code', 'Room codes must be exactly 6 digits.', { fatal: true });
    }

    const room = store.get(code);
    if (!room || room.ended) {
      throw new AppError('room-not-found', 'This room is no longer available.', { fatal: true });
    }

    const role = message.role === 'host' ? 'host' : 'player';
    const now = Date.now();

    if (role === 'host') {
      if (!room.isHost(ws.meta.clientId)) {
        throw new AppError('not-host', 'This browser is not the host of that room.', {
          fatal: true
        });
      }
      supersede(room.code, 'host', null, ws);
      bindSocket(ws, room, 'host', null, now);
      send(ws, welcomeMessage(room, 'host', null, now));
    } else {
      const player = room.resumePlayer(ws.meta.clientId, now);
      if (!player) {
        throw new AppError('player-not-found', 'No saved seat in that room. Join again.', {
          fatal: true
        });
      }
      supersede(room.code, 'player', player.id, ws);
      bindSocket(ws, room, 'player', player.id, now);
      send(ws, welcomeMessage(room, 'player', player.id, now));
    }

    broadcastState(room);
  }

  function handleBuzz(ws, message) {
    const room = requireRoom(ws);
    if (ws.meta.role !== 'player' || !ws.meta.playerId) {
      throw new AppError('not-player', 'Only players can buzz.');
    }

    const now = Date.now();

    const offset = ws.meta.clock?.offset;
    const clockAge = now - (ws.meta.clockAt || 0);
    if (!Number.isFinite(offset) || clockAge > 90_000) {
      send(ws, {
        type: 'buzzRejected',
        reason: 'clock-syncing',
        message: 'Clock sync is still in progress. Try again in a moment.'
      });
      requestClock(ws);
      return;
    }

    if (now - ws.meta.lastBuzzAt < 200) {
      send(ws, { type: 'buzzRejected', reason: 'rate-limited', message: 'Slow down a little.' });
      return;
    }
    ws.meta.lastBuzzAt = now;

    const player = room.players.get(ws.meta.playerId);
    if (!player) {
      send(ws, {
        type: 'buzzRejected',
        reason: 'not-in-room',
        message: 'You are no longer in this session.'
      });
      return;
    }

    const tz = typeof message.tz === 'string' ? message.tz.slice(0, 64) : 'UTC';
    const result = room.addBuzz(player, {
      clickAt: Number(message.clickAt),
      tz,
      offset,
      roundId: message.roundId,
      now
    });

    if (!result.ok) {
      const messages = {
        locked: 'The buzzers are locked. Wait for the host.',
        'already-buzzed': 'You already buzzed this round.',
        'stale-round': 'A new round started. Try again.',
        'clock-syncing': 'Clock sync is still in progress. Try again in a moment.'
      };
      send(ws, {
        type: 'buzzRejected',
        reason: result.reason,
        message: messages[result.reason] || 'Buzz rejected.'
      });
      return;
    }

    send(ws, {
      type: 'buzzAccepted',
      rank: result.rank,
      clickServer: result.buzz.clickServer,
      sinceFirstMs: result.sinceFirstMs,
      serverTime: now
    });
    broadcastState(room);
  }

  function handleHostAction(ws, message) {
    const room = requireRoom(ws);
    requireHost(ws, room);

    const now = Date.now();
    room.hostLastSeen = now;

    switch (message.action) {
      case 'lock':
        room.lock(now);
        break;
      case 'unlock':
        room.unlock(now);
        break;
      case 'newRound':
        room.newRound(now);
        break;
      case 'kick': {
        const playerId = typeof message.playerId === 'string' ? message.playerId : '';
        const player = room.players.get(playerId);
        if (!player) throw new AppError('not-found', 'That player is no longer here.');

        room.removePlayer(playerId);
        for (const client of wss.clients) {
          if (client.meta?.roomCode === room.code && client.meta.playerId === playerId) {
            client.meta.kicked = true;
            send(client, { type: 'kicked', message: 'The host removed you from the session.' });
            try {
              client.close(4002, 'kicked');
            } catch {
              client.terminate();
            }
          }
        }
        break;
      }
      case 'end': {
        const raw = JSON.stringify({ type: 'ended', reason: 'host-ended' });
        for (const client of wss.clients) {
          if (client.meta?.roomCode === room.code) {
            sendRaw(client, raw);
            try {
              client.close(4003, 'session ended');
            } catch {
              client.terminate();
            }
          }
        }
        store.delete(room.code);
        return;
      }
      default:
        throw new AppError('bad-action', 'Unknown host action.');
    }

    broadcastState(room);
  }

  function handleClock(ws, message) {
    const pending = ws.meta.pendingSync;
    const t1 = pending.get(message.id);
    if (t1 === undefined) return;
    pending.delete(message.id);

    const t4 = Date.now();
    const sample = clockSample({
      t1,
      t2: Number(message.t2),
      t3: Number(message.t3),
      t4
    });
    if (!sample) return;

    ws.meta.samples = addClockSample(ws.meta.samples, sample);
    ws.meta.clock = bestClock(ws.meta.samples);
    ws.meta.clockAt = t4;
    send(ws, {
      type: 'clock',
      rtt: Math.round(sample.rtt),
      samples: ws.meta.samples.length
    });
  }

  function handleMessage(ws, message) {
    switch (message.type) {
      case 'ping':
        send(ws, { type: 'pong', serverTime: Date.now() });
        return;
      case 'timesync':
        handleClock(ws, message);
        return;
      case 'clock-sync':
        requestClock(ws);
        return;
      case 'host':
        handleHost(ws, message);
        return;
      case 'join':
        handleJoin(ws, message);
        return;
      case 'resume':
        handleResume(ws, message);
        return;
      case 'buzz':
        handleBuzz(ws, message);
        return;
      case 'hostAction':
        handleHostAction(ws, message);
        return;
      default:
        throw new AppError('bad-type', 'Unknown message type.');
    }
  }

  function requestClock(ws) {
    if (ws.readyState !== WebSocket.OPEN) return;
    const id = String(++ws.meta.syncSeq);
    const t1 = Date.now();
    ws.meta.pendingSync.set(id, t1);
    // Keep the pending map bounded if a client never answers.
    if (ws.meta.pendingSync.size > 20) {
      const oldest = ws.meta.pendingSync.keys().next().value;
      ws.meta.pendingSync.delete(oldest);
    }
    send(ws, { type: 'timesync', id, t1 });
  }

  wss.on('connection', (ws, req, clientId) => {
    ws.meta = {
      id: crypto.randomUUID(),
      ip: req.socket.remoteAddress || '',
      clientId,
      role: null,
      roomCode: null,
      playerId: null,
      syncSeq: 0,
      pendingSync: new Map(),
      samples: [],
      clock: null,
      clockAt: 0,
      isAlive: true,
      lastBuzzAt: 0,
      superseded: false,
      kicked: false
    };

    ws.on('pong', () => {
      ws.meta.isAlive = true;
    });

    ws.on('error', () => {
      // Close/terminate paths handle cleanup.
    });

    ws.on('message', (data) => {
      let message;
      try {
        message = JSON.parse(data.toString());
      } catch {
        send(ws, { type: 'error', code: 'bad-json', message: 'Invalid message.' });
        return;
      }

      if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
        send(ws, { type: 'error', code: 'bad-message', message: 'Invalid message.' });
        return;
      }

      try {
        handleMessage(ws, message);
      } catch (error) {
        if (error instanceof AppError) {
          send(ws, {
            type: 'error',
            code: error.code,
            message: error.message,
            fatal: error.fatal
          });
          return;
        }
        console.error('Unexpected WebSocket error:', error);
        send(ws, {
          type: 'error',
          code: 'internal',
          message: 'Something went wrong on the server.'
        });
      }
    });

    ws.on('close', () => {
      const room = store.get(ws.meta.roomCode);
      if (!room) return;

      const now = Date.now();
      room.detach(now);

      if (!ws.meta.superseded && !ws.meta.kicked) {
        if (ws.meta.role === 'host') {
          room.hostConnected = false;
          room.hostLastSeen = now;
        } else if (ws.meta.playerId) {
          room.markPlayerDisconnected(ws.meta.playerId, now);
        }
      }

      broadcastState(room);
    });

    send(ws, { type: 'hello', protocol: 1, serverTime: Date.now() });
    requestClock(ws);
    setTimeout(() => requestClock(ws), 250).unref();
    setTimeout(() => requestClock(ws), 800).unref();
  });

  const heartbeat = setInterval(() => {
    for (const client of wss.clients) {
      if (client.meta.isAlive === false) {
        client.terminate();
        continue;
      }
      client.meta.isAlive = false;
      try {
        client.ping();
        requestClock(client);
      } catch {
        client.terminate();
      }
    }
  }, 30_000);
  heartbeat.unref();

  const sweeper = setInterval(() => {
    const now = Date.now();
    const { removed, changed } = store.sweep(now);

    for (const room of removed) {
      const raw = JSON.stringify({ type: 'ended', reason: 'expired' });
      for (const client of wss.clients) {
        if (client.meta?.roomCode !== room.code) continue;
        sendRaw(client, raw);
        try {
          client.close(4003, 'session expired');
        } catch {
          client.terminate();
        }
      }
    }

    for (const room of changed) {
      if (store.rooms.has(room.code)) broadcastState(room);
    }

    for (const [ip, entry] of joinAttempts) {
      if (now > entry.reset) joinAttempts.delete(ip);
    }
  }, 30_000);
  sweeper.unref();

  function listen({ host = '0.0.0.0', port = 6101 } = {}) {
    return new Promise((resolve, reject) => {
      const onError = (error) => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        const address = server.address();
        resolve({ host, port: address.port });
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });
  }

  async function close() {
    clearInterval(heartbeat);
    clearInterval(sweeper);

    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
        // Ignore.
      }
    }

    await new Promise((resolve) => {
      wss.close(() => resolve());
    });

    if (server.listening) {
      await new Promise((resolve) => {
        server.close(() => resolve());
      });
    }
  }

  return { server, wss, store, listen, close };
}

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const app = createApp();
  const host = process.env.HOST || '0.0.0.0';
  const port = Number(process.env.PORT) || 6101;

  app
    .listen({ host, port })
    .then(({ port: actualPort }) => {
      console.log(`Buzzer listening on http://${host}:${actualPort}`);
    })
    .catch((error) => {
      console.error('Failed to start Buzzer:', error);
      process.exit(1);
    });

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down...`);
    const force = setTimeout(() => process.exit(0), 3_000);
    force.unref();
    app.close().finally(() => process.exit(0));
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
