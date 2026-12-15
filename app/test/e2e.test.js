import assert from 'node:assert/strict';
import test from 'node:test';
import { WebSocket } from 'ws';

import { createApp } from '../src/server.js';

async function getCookie(baseUrl) {
  const response = await fetch(`${baseUrl}/`, {
    headers: { Connection: 'close' },
    redirect: 'manual'
  });
  await response.text();
  const setCookie = response.headers.get('set-cookie');
  assert.ok(setCookie, 'the first page request should set an identity cookie');
  return setCookie.split(';')[0];
}

class TestClient {
  constructor(ws, { syncClock = true } = {}) {
    this.ws = ws;
    this.syncClock = syncClock;
    this.messages = [];
    this.waiters = [];
    ws.on('message', (data) => this.onMessage(data));
  }

  static async connect(url, cookie, { syncClock = true } = {}) {
    const ws = new WebSocket(url, { headers: { Cookie: cookie } });
    const client = new TestClient(ws, { syncClock });
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    if (syncClock) await client.waitFor('clock', null, 5_000);
    return client;
  }

  onMessage(data) {
    const message = JSON.parse(data.toString());
    if (message.type === 'timesync' && this.syncClock) {
      const t2 = Date.now();
      const t3 = Date.now();
      this.send({ type: 'timesync', id: message.id, t2, t3 });
    }
    this.deliver(message);
  }

  deliver(message) {
    const index = this.waiters.findIndex(
      (waiter) =>
        waiter.type === message.type &&
        (!waiter.predicate || waiter.predicate(message))
    );
    if (index >= 0) {
      const waiter = this.waiters.splice(index, 1)[0];
      clearTimeout(waiter.timer);
      waiter.resolve(message);
      return;
    }

    this.messages.push(message);
    if (this.messages.length > 300) this.messages.shift();
  }

  waitFor(type, predicate = null, timeout = 3_000) {
    const index = this.messages.findIndex(
      (message) =>
        message.type === type && (!predicate || predicate(message))
    );
    if (index >= 0) return Promise.resolve(this.messages.splice(index, 1)[0]);

    return new Promise((resolve, reject) => {
      const waiter = {
        type,
        predicate,
        resolve,
        reject,
        timer: null
      };
      waiter.timer = setTimeout(() => {
        const current = this.waiters.indexOf(waiter);
        if (current >= 0) this.waiters.splice(current, 1);
        reject(new Error(`Timed out waiting for "${type}"`));
      }, timeout);
      this.waiters.push(waiter);
    });
  }

  send(payload) {
    this.ws.send(JSON.stringify(payload));
  }

  close() {
    if (this.ws.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise((resolve) => {
      this.ws.once('close', resolve);
      this.ws.close();
    });
  }
}

test('subpath hosting redirects and serves assets relatively', async (t) => {
  const app = createApp();
  const { port } = await app.listen({ host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await app.close();
  });

  const redirect = await fetch(`${base}/buzzerapp`, {
    headers: { Connection: 'close' },
    redirect: 'manual'
  });
  await redirect.text();
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get('location'), '/buzzerapp/');

  const page = await fetch(`${base}/buzzerapp/`, { headers: { Connection: 'close' } });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Buzzer/);

  const asset = await fetch(`${base}/buzzerapp/styles.css`, {
    headers: { Connection: 'close' }
  });
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get('content-type'), /text\/css/);
  await asset.text();
});

test('SEO tags, canonical URLs, robots and sitemap are request-aware', async (t) => {
  const app = createApp();
  const { port } = await app.listen({ host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await app.close();
  });

  const pageResponse = await fetch(`${base}/`, {
    headers: { Connection: 'close' }
  });
  const html = await pageResponse.text();
  assert.equal(pageResponse.status, 200);

  assert.match(html, /<title>Buzzer — Fair Real-Time Quiz Buzzer<\/title>/);
  assert.match(html, /name="description"/);
  assert.match(html, /name="keywords"/);
  assert.match(html, /<meta name="author" content="Rajkumar Pramanik"/);
  assert.ok(html.includes(`rel="canonical" href="${base}/"`));
  assert.ok(html.includes(`property="og:url" content="${base}/"`));
  assert.ok(html.includes(`property="og:image" content="${base}/og-image.png"`));
  assert.ok(html.includes(`name="twitter:image" content="${base}/og-image.png"`));
  assert.ok(html.includes('rel="manifest" href="manifest.webmanifest"'));
  assert.ok(html.includes(`<base href="${base}/">`));
  assert.match(html, /name="buzzer-base-locked" content="0"/);
  assert.doesNotMatch(html, /__SITE_URL|__BASE_|__CSP_NONCE|__ROBOTS_CONTENT/);
  assert.ok(
    html.indexOf("document.querySelector('base')") < html.indexOf('rel="stylesheet"'),
    'base normalizer must run before the stylesheet'
  );

  const csp = pageResponse.headers.get('content-security-policy') || '';
  const cspNonce = csp.match(/'nonce-([^']+)'/)?.[1];
  assert.ok(cspNonce, 'HTML CSP should include a nonce');
  assert.match(csp, /base-uri 'self'/);

  const boot = html.match(/<script nonce="([^"]+)">/);
  assert.ok(boot, 'base normalizer script should have a nonce');
  assert.equal(boot[1], cspNonce);

  const structured = html.match(
    /<script type="application\/ld\+json" nonce="([^"]+)">([\s\S]*?)<\/script>/
  );
  assert.ok(structured, 'WebApplication JSON-LD should be present');
  assert.equal(structured[1], cspNonce);

  const schema = JSON.parse(structured[2]);
  assert.equal(schema['@type'], 'WebApplication');
  assert.equal(schema.name, 'Buzzer');
  assert.equal(schema.url, `${base}/`);
  assert.equal(schema.image, `${base}/og-image.png`);
  assert.equal(schema.author.name, 'Rajkumar Pramanik');
  assert.ok(Array.isArray(schema.featureList) && schema.featureList.length > 0);

  // Invite URLs are not indexable.
  const codeResponse = await fetch(`${base}/?code=123456`, {
    headers: { Connection: 'close' }
  });
  const codeHtml = await codeResponse.text();
  assert.match(codeHtml, /name="robots" content="noindex, nofollow"/);
  assert.equal(codeResponse.headers.get('x-robots-tag'), 'noindex, nofollow');

  // Subpath and proxy-prefix canonical URLs.
  const subpath = await fetch(`${base}/buzzerapp/`, { headers: { Connection: 'close' } });
  const subpathHtml = await subpath.text();
  assert.ok(subpathHtml.includes(`rel="canonical" href="${base}/buzzerapp/"`));
  assert.ok(subpathHtml.includes(`property="og:image" content="${base}/buzzerapp/og-image.png"`));
  assert.ok(subpathHtml.includes(`<base href="${base}/buzzerapp/">`));

  const prefixed = await fetch(`${base}/`, {
    headers: { Connection: 'close', 'X-Forwarded-Prefix': '/quiz' }
  });
  const prefixedHtml = await prefixed.text();
  assert.ok(prefixedHtml.includes(`rel="canonical" href="${base}/quiz/"`));

  // robots.txt and sitemap.xml are generated for the request origin.
  const robots = await fetch(`${base}/robots.txt`, { headers: { Connection: 'close' } });
  const robotsText = await robots.text();
  assert.equal(robots.status, 200);
  assert.match(robotsText, /Disallow: \/\*\?code=/);
  assert.ok(robotsText.includes(`Sitemap: ${base}/sitemap.xml`));

  const sitemap = await fetch(`${base}/sitemap.xml`, { headers: { Connection: 'close' } });
  const sitemapText = await sitemap.text();
  assert.equal(sitemap.status, 200);
  assert.match(sitemap.headers.get('content-type'), /application\/xml/);
  assert.ok(sitemapText.includes(`<loc>${base}/</loc>`));

  const assets = [
    ['/favicon.svg', /image\/svg\+xml/],
    ['/favicon-32.png', /image\/png/],
    ['/apple-touch-icon.png', /image\/png/],
    ['/icon-150.png', /image\/png/],
    ['/icon-192.png', /image\/png/],
    ['/icon-512.png', /image\/png/],
    ['/og-image.png', /image\/png/],
    ['/manifest.webmanifest', /application\/manifest\+json/],
    ['/browserconfig.xml', /application\/xml/]
  ];

  for (const [path, contentType] of assets) {
    const response = await fetch(`${base}${path}`, { headers: { Connection: 'close' } });
    assert.equal(response.status, 200, `${path} should exist`);
    assert.match(response.headers.get('content-type') || '', contentType);
    await response.arrayBuffer();
  }
});

test('X-Forwarded-Prefix sets the mount path while the domain comes from the request', async (t) => {
  const app = createApp();
  const { port } = await app.listen({ host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${port}`;
  const prefixHeaders = {
    Connection: 'close',
    'X-Forwarded-Prefix': '/buzzerapp'
  };

  t.after(async () => {
    await app.close();
  });

  const page = await fetch(`${base}/`, { headers: prefixHeaders });
  const html = await page.text();
  assert.equal(page.status, 200);
  assert.ok(html.includes(`rel="canonical" href="${base}/buzzerapp/"`));
  assert.ok(html.includes(`property="og:url" content="${base}/buzzerapp/"`));
  assert.ok(html.includes(`property="og:image" content="${base}/buzzerapp/og-image.png"`));
  assert.ok(html.includes(`<base href="${base}/buzzerapp/">`));
  assert.match(html, /name="buzzer-base-locked" content="1"/);

  const mountPage = await fetch(`${base}/buzzerapp/`, {
    headers: { Connection: 'close' }
  });
  assert.equal(mountPage.status, 200);
  const mountHtml = await mountPage.text();
  assert.ok(mountHtml.includes(`<base href="${base}/buzzerapp/">`));

  const asset = await fetch(`${base}/styles.css`, { headers: prefixHeaders });
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get('content-type'), /text\/css/);
  await asset.text();

  const forwarded = await fetch(`${base}/`, {
    headers: {
      ...prefixHeaders,
      'X-Forwarded-Host': 'example.test',
      'X-Forwarded-Proto': 'https'
    }
  });
  const forwardedHtml = await forwarded.text();
  assert.ok(
    forwardedHtml.includes('rel="canonical" href="https://example.test/buzzerapp/"')
  );

  const sitemap = await fetch(`${base}/sitemap.xml`, { headers: prefixHeaders });
  const sitemapText = await sitemap.text();
  assert.ok(sitemapText.includes(`<loc>${base}/buzzerapp/</loc>`));
});

test('cross-origin websocket handshakes are rejected by default', async (t) => {
  const app = createApp();
  const { port } = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await app.close();
  });

  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
    origin: 'http://evil.example'
  });

  const result = await new Promise((resolve) => {
    ws.once('unexpected-response', (_request, response) => {
      response.resume();
      resolve({ status: response.statusCode });
    });
    ws.once('error', (error) => resolve({ error: error.message }));
    ws.once('open', () => {
      resolve({ opened: true });
      ws.close();
    });
  });

  assert.equal(result.status, 403);
});

test('same cookie with a new name keeps one player seat', async (t) => {
  const app = createApp();
  const { port } = await app.listen({ host: '127.0.0.1', port: 0 });
  const httpBase = `http://127.0.0.1:${port}`;
  const wsBase = `ws://127.0.0.1:${port}/ws`;
  const clients = [];

  t.after(async () => {
    await Promise.all(clients.map((client) => client.close().catch(() => {})));
    await app.close();
  });

  const connect = async (cookie) => {
    const client = await TestClient.connect(wsBase, cookie);
    clients.push(client);
    return client;
  };

  const hostCookie = await getCookie(httpBase);
  const playerCookie = await getCookie(httpBase);

  const host = await connect(hostCookie);
  host.send({ type: 'host', code: '111222' });
  await host.waitFor('welcome');

  const p1 = await connect(playerCookie);
  p1.send({ type: 'join', code: '111222', name: 'Alice' });
  const p1Welcome = await p1.waitFor('welcome');

  await p1.close();
  await host.waitFor('state', (state) =>
    state.players.some((player) => player.id === p1Welcome.playerId && !player.connected)
  );

  // Leave, change the name, rejoin the same room with the same cookie.
  const p2 = await connect(playerCookie);
  p2.send({ type: 'join', code: '111222', name: 'Alicia' });
  const p2Welcome = await p2.waitFor('welcome');
  assert.equal(p2Welcome.playerId, p1Welcome.playerId);
  assert.equal(p2Welcome.state.players.length, 1);
  assert.equal(p2Welcome.state.players[0].name, 'Alicia');

  // Another tab with the same cookie and another name still replaces the
  // same seat and supersedes the previous connection.
  const p3 = await connect(playerCookie);
  p3.send({ type: 'join', code: '111222', name: 'Alex' });
  const p3Welcome = await p3.waitFor('welcome');
  assert.equal(p3Welcome.playerId, p1Welcome.playerId);
  assert.equal(p3Welcome.state.players.length, 1);
  assert.equal(p3Welcome.state.players[0].name, 'Alex');

  await p2.waitFor('superseded');
  const hostState = await host.waitFor(
    'state',
    (state) => state.players.length === 1 && state.players[0].name === 'Alex'
  );
  assert.equal(hostState.players[0].id, p1Welcome.playerId);
});

test('buzz is rejected until the current connection has a clock sample', async (t) => {
  const app = createApp();
  const { port } = await app.listen({ host: '127.0.0.1', port: 0 });
  const httpBase = `http://127.0.0.1:${port}`;
  const wsBase = `ws://127.0.0.1:${port}/ws`;
  const clients = [];

  t.after(async () => {
    await Promise.all(clients.map((client) => client.close().catch(() => {})));
    await app.close();
  });

  const hostCookie = await getCookie(httpBase);
  const playerCookie = await getCookie(httpBase);

  const host = await TestClient.connect(wsBase, hostCookie);
  clients.push(host);
  host.send({ type: 'host', code: '112233' });
  await host.waitFor('welcome');

  // This client deliberately does not answer the initial timesync messages.
  const player = await TestClient.connect(wsBase, playerCookie, { syncClock: false });
  clients.push(player);
  player.send({ type: 'join', code: '112233', name: 'NoClock' });
  await player.waitFor('welcome');

  host.send({ type: 'hostAction', action: 'newRound' });
  await host.waitFor('state', (state) => state.locked === true);
  host.send({ type: 'hostAction', action: 'unlock' });
  const open = await host.waitFor('state', (state) => state.locked === false);

  player.send({
    type: 'buzz',
    roundId: open.roundId,
    clickAt: Date.now(),
    tz: 'UTC'
  });
  const rejected = await player.waitFor('buzzRejected');
  assert.equal(rejected.reason, 'clock-syncing');

  // Starting syncing and asking for a sample makes the next buzz work.
  player.syncClock = true;
  player.send({ type: 'clock-sync' });
  await player.waitFor('clock');

  player.send({
    type: 'buzz',
    roundId: open.roundId,
    clickAt: Date.now(),
    tz: 'UTC'
  });
  const accepted = await player.waitFor('buzzAccepted');
  assert.equal(accepted.rank, 1);
});

test('cookie identity, host-chosen codes, rejoin, presence and isolation', async (t) => {
  const app = createApp();
  const { port } = await app.listen({ host: '127.0.0.1', port: 0 });
  const httpBase = `http://127.0.0.1:${port}`;
  const wsBase = `ws://127.0.0.1:${port}/ws`;

  const clients = [];
  t.after(async () => {
    await Promise.all(clients.map((client) => client.close().catch(() => {})));
    await app.close();
  });

  async function connect(cookie) {
    const client = await TestClient.connect(wsBase, cookie);
    clients.push(client);
    return client;
  }

  const hostCookie = await getCookie(httpBase);
  const p1Cookie = await getCookie(httpBase);
  const p2Cookie = await getCookie(httpBase);

  // Reusing a cookie must not issue a second identity cookie.
  const repeat = await fetch(`${httpBase}/`, {
    headers: { Connection: 'close', Cookie: hostCookie }
  });
  await repeat.text();
  assert.equal(repeat.headers.get('set-cookie'), null);

  const host = await connect(hostCookie);
  host.send({ type: 'host', code: '123456' });
  const hostWelcome = await host.waitFor('welcome');
  assert.equal(hostWelcome.role, 'host');
  assert.equal(hostWelcome.code, '123456');
  assert.equal(hostWelcome.state.hostConnected, true);

  const p1 = await connect(p1Cookie);
  p1.send({ type: 'join', code: '123456', name: 'Alice' });
  const p1Welcome = await p1.waitFor('welcome');
  assert.equal(p1Welcome.role, 'player');
  assert.equal(p1Welcome.state.players.length, 1);

  const p2 = await connect(p2Cookie);
  p2.send({ type: 'join', code: '123456', name: 'Bob' });
  const p2Welcome = await p2.waitFor('welcome');

  await host.waitFor('state', (state) => state.players.length === 2);

  // Same cookie in another tab resumes the same seat, not a duplicate.
  const p1b = await connect(p1Cookie);
  p1b.send({ type: 'resume', role: 'player', code: '123456' });
  const p1bWelcome = await p1b.waitFor('welcome');
  assert.equal(p1bWelcome.playerId, p1Welcome.playerId);
  await p1.waitFor('superseded');
  const afterResume = await host.waitFor('state', (state) => state.players.length === 2);
  assert.equal(afterResume.players.filter((player) => player.connected).length, 2);

  // A player disconnect is visible to the host.
  await p2.close();
  const p2Offline = await host.waitFor('state', (state) =>
    state.players.some((player) => player.id === p2Welcome.playerId && !player.connected)
  );
  assert.equal(p2Offline.players.find((player) => player.id === p2Welcome.playerId).connected, false);

  // A host disconnect is visible to the remaining player.
  await host.close();
  const hostOffline = await p1b.waitFor('state', (state) => state.hostConnected === false);
  assert.equal(hostOffline.hostConnected, false);

  // The host returns using the same cookie and is recognised without a token.
  const host2 = await connect(hostCookie);
  host2.send({ type: 'resume', role: 'host', code: '123456' });
  const host2Welcome = await host2.waitFor('welcome');
  assert.equal(host2Welcome.role, 'host');
  assert.equal(host2Welcome.code, '123456');
  await p1b.waitFor('state', (state) => state.hostConnected === true);

  // The player returns using the same cookie and the same room code.
  const p2b = await connect(p2Cookie);
  p2b.send({ type: 'resume', role: 'player', code: '123456' });
  const p2bWelcome = await p2b.waitFor('welcome');
  assert.equal(p2bWelcome.playerId, p2Welcome.playerId);

  // Start a fresh round and rank by the local device click instants.
  host2.send({ type: 'hostAction', action: 'newRound' });
  await host2.waitFor('state', (state) => state.locked === true);
  host2.send({ type: 'hostAction', action: 'unlock' });
  const open = await host2.waitFor('state', (state) => state.locked === false);
  const roundId = open.roundId;
  await new Promise((resolve) => setTimeout(resolve, 250));

  const clickBase = Date.now();

  // Bob clicks later, but his packet arrives first.
  p2b.send({
    type: 'buzz',
    roundId,
    clickAt: clickBase - 40,
    tz: 'UTC'
  });
  const firstArrival = await p2b.waitFor('buzzAccepted');
  assert.equal(firstArrival.rank, 1);

  // Alice clicked earlier, but her packet arrives about a second later.
  // She must still win.
  await new Promise((resolve) => setTimeout(resolve, 900));
  p1b.send({
    type: 'buzz',
    roundId,
    clickAt: clickBase - 120,
    tz: 'UTC'
  });
  const lateArrival = await p1b.waitFor('buzzAccepted');
  assert.equal(lateArrival.rank, 1);

  const ranked = await host2.waitFor('state', (state) => state.buzzes.length === 2);
  assert.deepEqual(ranked.buzzes.map((buzz) => buzz.name), ['Alice', 'Bob']);
  assert.equal(ranked.buzzes[0].sinceFirstMs, 0);
  assert.ok(ranked.buzzes[1].sinceFirstMs > 0);

  // Lock rejects new buzzes.
  host2.send({ type: 'hostAction', action: 'lock' });
  await host2.waitFor('state', (state) => state.locked === true);
  await new Promise((resolve) => setTimeout(resolve, 250));
  p1b.send({
    type: 'buzz',
    roundId,
    clickAt: Date.now(),
    tz: 'UTC'
  });
  const rejected = await p1b.waitFor('buzzRejected');
  assert.equal(rejected.reason, 'locked');

  // A second room is fully isolated.
  const hostBCookie = await getCookie(httpBase);
  const hostB = await connect(hostBCookie);
  hostB.send({ type: 'host', code: '654321' });
  const hostBWelcome = await hostB.waitFor('welcome');
  assert.equal(hostBWelcome.code, '654321');

  const p3Cookie = await getCookie(httpBase);
  const p3 = await connect(p3Cookie);
  p3.send({ type: 'join', code: '654321', name: 'Cara' });
  await p3.waitFor('welcome');
  const roomBState = await hostB.waitFor('state', (state) => state.players.length === 1);
  assert.equal(roomBState.buzzes.length, 0);

  const roomA = app.store.get('123456');
  const roomB = app.store.get('654321');
  assert.equal(roomA.players.size, 2);
  assert.equal(roomA.buzzes.length, 2);
  assert.equal(roomB.players.size, 1);
  assert.equal(roomB.buzzes.length, 0);

  // Someone else's cookie cannot take over an existing room code.
  const outsiderCookie = await getCookie(httpBase);
  const outsider = await connect(outsiderCookie);
  outsider.send({ type: 'host', code: '123456' });
  const taken = await outsider.waitFor('error');
  assert.equal(taken.code, 'code-taken');
  assert.equal(taken.fatal, true);

  // The host must enter a valid 6-digit code.
  outsider.send({ type: 'host', code: '12345' });
  const invalid = await outsider.waitFor('error');
  assert.equal(invalid.code, 'invalid-code');
  assert.equal(invalid.fatal, true);

  outsider.send({ type: 'host' });
  const missing = await outsider.waitFor('error');
  assert.equal(missing.code, 'invalid-code');
});
