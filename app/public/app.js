const LAST_HOST_STORAGE = 'buzzer.lastHostCode';
const LAST_PLAYER_STORAGE = 'buzzer.lastPlayer';
const NAME_STORAGE = 'buzzer.name';

const $ = (id) => document.getElementById(id);

const els = {
  conn: $('conn'),
  connText: $('connText'),
  navSession: $('navSession'),
  navSessionCode: $('navSessionCode'),
  toast: $('toast'),
  views: {
    landing: $('view-landing'),
    player: $('view-player'),
    host: $('view-host')
  },
  joinForm: $('joinForm'),
  joinCode: $('joinCode'),
  joinName: $('joinName'),
  hostForm: $('hostForm'),
  hostBtn: $('hostBtn'),
  hostCodeInput: $('hostCodeInput'),
  resumePlayerBtn: $('resumePlayerBtn'),

  playerCode: $('playerCode'),
  playerName: $('playerName'),
  playerHostStatus: $('playerHostStatus'),
  playerState: $('playerState'),
  playerCount: $('playerCount'),
  playerRankList: $('playerRankList'),
  playerResult: $('playerResult'),
  playerBanner: $('playerBanner'),
  playerBannerText: $('playerBannerText'),
  buzzBtn: $('buzzBtn'),
  buzzHint: $('buzzHint'),
  leaveBtn: $('leaveBtn'),

  hostCode: $('hostCode'),
  hostCount: $('hostCount'),
  hostState: $('hostState'),
  hostLockBtn: $('hostLockBtn'),
  hostNewRoundBtn: $('hostNewRoundBtn'),
  hostLinkBtn: $('hostLinkBtn'),
  hostLeaveBtn: $('hostLeaveBtn'),
  hostEndBtn: $('hostEndBtn'),
  hostRankList: $('hostRankList'),
  hostPlayerHint: $('hostPlayerHint'),

  confirmDialog: $('confirmDialog'),
  confirmTitle: $('confirmTitle'),
  confirmMessage: $('confirmMessage'),
  confirmCancel: $('confirmCancel'),
  confirmAccept: $('confirmAccept')
};

const state = {
  ws: null,
  status: 'idle',
  role: null,
  code: null,
  playerId: null,
  room: null,
  lastRoundId: null,
  localBuzzRound: null,
  reconnectAttempt: 0,
  reconnectTimer: null,
  heartbeatTimer: null,
  pongTimer: null,
  clockRetryTimer: null,
  pendingAuth: null,
  authInFlight: false,
  ended: false,
  superseded: false,
  clockSynced: false
};

let wakeLock = null;
let wakeLockPending = false;

/* ---------- storage ---------- */

const storage = {
  get(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      // Private mode / storage disabled.
    }
  },
  del(key) {
    try {
      localStorage.removeItem(key);
    } catch {
      // Ignore.
    }
  }
};

function readJson(key) {
  try {
    const raw = storage.get(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/* ---------- formatting ---------- */

const timeFormatters = new Map();

function formatterFor(timeZone) {
  if (!timeZone) return null;
  if (timeFormatters.has(timeZone)) return timeFormatters.get(timeZone);
  let formatter = null;
  try {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hourCycle: 'h23',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    });
  } catch {
    formatter = null;
  }
  timeFormatters.set(timeZone, formatter);
  return formatter;
}

function formatTimeInZone(timestamp, timeZone) {
  const date = new Date(timestamp);
  const formatter = formatterFor(timeZone);
  const base = formatter
    ? formatter.format(date)
    : date.toLocaleTimeString([], {
        hour12: false,
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
      });
  return `${base}.${String(date.getMilliseconds()).padStart(3, '0')}`;
}

function formatDelta(ms) {
  if (!Number.isFinite(ms)) return '0.000s';
  return `${(Math.max(0, ms) / 1000).toFixed(3)}s`;
}

function ordinal(n) {
  const value = Number(n);
  if (!Number.isFinite(value)) return '';
  const mod100 = value % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${value}th`;
  switch (value % 10) {
    case 1:
      return `${value}st`;
    case 2:
      return `${value}nd`;
    case 3:
      return `${value}rd`;
    default:
      return `${value}th`;
  }
}

function localTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function normalizeCode(value) {
  return String(value || '')
    .replace(/\D/g, '')
    .slice(0, 6);
}

function inviteUrl(code) {
  const url = new URL(document.baseURI);
  url.search = '';
  url.hash = '';
  if (url.pathname.endsWith('.html')) {
    url.pathname = url.pathname.slice(0, url.pathname.lastIndexOf('/') + 1);
  } else if (!url.pathname.endsWith('/')) {
    url.pathname += '/';
  }
  url.searchParams.set('code', code);
  return url.toString();
}

function setCodeInUrl(code) {
  try {
    const url = new URL(location.href);
    url.searchParams.set('code', code);
    history.replaceState({}, '', url);
  } catch {
    // Ignore.
  }
}

function clearCodeFromUrl() {
  try {
    const url = new URL(location.href);
    url.searchParams.delete('code');
    history.replaceState({}, '', url);
  } catch {
    // Ignore.
  }
}

/* ---------- UI helpers ---------- */

function showView(name) {
  for (const [key, element] of Object.entries(els.views)) {
    element.hidden = key !== name;
  }
  if (name === 'landing') {
    document.title = 'Buzzer';
  } else if (state.code) {
    document.title = `${state.code} · Buzzer`;
  }
  updateNavSession();
  updateBanner();
}

function updateNavSession() {
  const hasSession = Boolean(state.code);
  els.navSession.hidden = !hasSession;
  els.navSessionCode.textContent = hasSession ? state.code : '------';
}

function toast(message, { error = false } = {}) {
  els.toast.textContent = message;
  els.toast.classList.toggle('error', error);
  els.toast.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => {
    els.toast.hidden = true;
  }, 3600);
}

function setStatus(status) {
  state.status = status;
  const labels = {
    idle: 'Connecting…',
    connecting: 'Connecting…',
    open: 'Live',
    reconnecting: 'Reconnecting…',
    closed: 'Offline'
  };
  let text = labels[status] || 'Connecting…';
  els.conn.dataset.state = status;
  els.connText.textContent = text;
  updateBanner();
  render();
}

function updateBanner() {
  const show = state.role === 'player' && state.status !== 'open';
  els.playerBanner.hidden = !show;
  if (!show) return;
  if (state.status === 'reconnecting') {
    const attempt = state.reconnectAttempt > 0 ? ` (attempt ${state.reconnectAttempt})` : '';
    els.playerBannerText.textContent = `Reconnecting${attempt}…`;
  } else if (state.status === 'connecting') {
    els.playerBannerText.textContent = 'Connecting…';
  } else {
    els.playerBannerText.textContent = 'Offline — tap to retry';
  }
}

function updateLandingDefaults() {
  const lastPlayer = readJson(LAST_PLAYER_STORAGE);
  const validPlayer = Boolean(lastPlayer && lastPlayer.code);
  els.resumePlayerBtn.hidden = !validPlayer;
  if (validPlayer) {
    els.resumePlayerBtn.textContent = `Rejoin ${lastPlayer.code}${
      lastPlayer.name ? ` as ${lastPlayer.name}` : ''
    }`;
    if (!els.joinCode.value) els.joinCode.value = lastPlayer.code;
    if (!els.joinName.value && lastPlayer.name) els.joinName.value = lastPlayer.name;
  }

  const lastHost = normalizeCode(storage.get(LAST_HOST_STORAGE));
  if (lastHost.length === 6 && !els.hostCodeInput.value) {
    els.hostCodeInput.value = lastHost;
  }
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${label} copied`);
  } catch {
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.className = 'copy-helper';
      document.body.append(area);
      area.select();
      document.execCommand('copy');
      area.remove();
      toast(`${label} copied`);
    } catch {
      toast(`Could not copy ${label.toLowerCase()}`, { error: true });
    }
  }
}

function confirmAction({
  title,
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  danger = false
}) {
  return new Promise((resolve) => {
    const dialog = els.confirmDialog;
    if (!dialog || dialog.open) {
      resolve(false);
      return;
    }

    dialog.returnValue = '';
    els.confirmTitle.textContent = title;
    els.confirmMessage.textContent = message;
    els.confirmCancel.textContent = cancelLabel;
    els.confirmAccept.textContent = confirmLabel;
    els.confirmAccept.className = danger ? 'btn danger-solid' : 'btn primary';

    let settled = false;
    const cleanup = () => {
      dialog.removeEventListener('cancel', onCancel);
      dialog.removeEventListener('click', onBackdrop);
      dialog.removeEventListener('close', onClose);
      els.confirmCancel.removeEventListener('click', onCancelClick);
      els.confirmAccept.removeEventListener('click', onAccept);
      document.body.classList.remove('modal-open');
    };
    const settle = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const onCancel = (event) => {
      event.preventDefault();
      dialog.close('cancel');
    };
    const onCancelClick = () => dialog.close('cancel');
    const onAccept = () => dialog.close('confirm');
    const onBackdrop = (event) => {
      if (event.target === dialog) dialog.close('cancel');
    };
    const onClose = () => settle(dialog.returnValue === 'confirm');

    dialog.addEventListener('cancel', onCancel);
    dialog.addEventListener('click', onBackdrop);
    dialog.addEventListener('close', onClose);
    els.confirmCancel.addEventListener('click', onCancelClick);
    els.confirmAccept.addEventListener('click', onAccept);
    document.body.classList.add('modal-open');

    try {
      dialog.showModal();
      els.confirmCancel.focus();
    } catch {
      settle(false);
    }
  });
}

/* ---------- websocket ---------- */

function wsUrl() {
  const meta = document.querySelector('meta[name="buzzer-ws-url"]')?.getAttribute('content');
  const override = window.__BUZZER_WS_URL__ || meta;
  if (override) return override;

  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  try {
    const url = new URL('ws', document.baseURI);
    url.protocol = protocol;
    return url.href;
  } catch {
    let directory = location.pathname;
    if (directory.endsWith('.html')) {
      directory = directory.slice(0, directory.lastIndexOf('/') + 1);
    }
    if (!directory.endsWith('/')) directory += '/';
    return `${protocol}//${location.host}${directory}ws`;
  }
}

function send(payload) {
  if (state.ws?.readyState !== WebSocket.OPEN) return false;
  try {
    state.ws.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

function connect() {
  if (
    state.ws &&
    (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)
  ) {
    return;
  }

  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
  setStatus(state.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');

  let ws;
  try {
    ws = new WebSocket(wsUrl());
  } catch {
    scheduleReconnect();
    return;
  }

  state.ws = ws;

  ws.addEventListener('open', () => onOpen(ws));
  ws.addEventListener('message', (event) => onMessage(ws, event));
  ws.addEventListener('close', () => onClose(ws));
  ws.addEventListener('error', () => {
    // The close event handles retries.
  });
}

function onOpen(ws) {
  if (state.ws !== ws) return;
  state.reconnectAttempt = 0;
  state.authInFlight = false;
  // A new connection needs a fresh server-side clock sample before its
  // buzzes can be ranked on the trusted local clock.
  state.clockSynced = false;
  setStatus('open');
  startHeartbeat();

  if (state.pendingAuth) {
    sendPendingAuth();
  } else if (state.role && state.code) {
    state.authInFlight = true;
    if (state.role === 'player') {
      send({ type: 'resume', role: 'player', code: state.code });
    } else {
      send({ type: 'resume', role: 'host', code: state.code });
    }
  }

  startClockRetry(ws);
}

function startClockRetry(ws) {
  stopClockRetry();
  state.clockRetryTimer = setInterval(() => {
    if (state.ws !== ws || state.clockSynced) {
      stopClockRetry();
      return;
    }
    send({ type: 'clock-sync' });
  }, 2_500);
}

function stopClockRetry() {
  clearInterval(state.clockRetryTimer);
  state.clockRetryTimer = null;
}

async function keepAwake() {
  if (!('wakeLock' in navigator)) return;
  if (document.visibilityState !== 'visible') return;
  if (!state.role) return;
  if (wakeLock || wakeLockPending) return;

  wakeLockPending = true;
  try {
    const lock = await navigator.wakeLock.request('screen');
    if (!state.role || document.visibilityState !== 'visible') {
      await lock.release().catch(() => {});
      return;
    }
    wakeLock = lock;
    lock.addEventListener('release', () => {
      if (wakeLock === lock) wakeLock = null;
    });
  } catch {
    wakeLock = null;
  } finally {
    wakeLockPending = false;
  }
}

async function releaseWakeLock() {
  if (!wakeLock) return;
  const lock = wakeLock;
  wakeLock = null;
  try {
    await lock.release();
  } catch {
    // Ignore.
  }
}

function onClose(ws) {
  if (state.ws !== ws) return;
  state.ws = null;
  state.clockSynced = false;
  stopClockRetry();
  stopHeartbeat();
  state.authInFlight = false;

  if (ws.__buzzerIntentional || state.ended || state.superseded) {
    setStatus('closed');
    return;
  }

  scheduleReconnect();
}

function scheduleReconnect() {
  if (state.reconnectTimer) return;
  if (state.ended || state.superseded) return;

  state.reconnectAttempt += 1;
  const base = Math.min(8000, 500 * 2 ** (state.reconnectAttempt - 1));
  const delay = Math.round(base * (0.8 + Math.random() * 0.4));
  setStatus('reconnecting');

  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    connect();
  }, delay);
}

function retryNow() {
  if (state.status === 'open') {
    if (state.ws?.readyState === WebSocket.OPEN) {
      send({ type: 'ping' });
      clearTimeout(state.pongTimer);
      state.pongTimer = setTimeout(() => {
        try {
          state.ws?.close();
        } catch {
          // Ignore.
        }
      }, 5_000);
    }
    return;
  }
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
  connect();
}

function startHeartbeat() {
  stopHeartbeat();
  state.heartbeatTimer = setInterval(() => {
    if (state.ws?.readyState !== WebSocket.OPEN) return;
    send({ type: 'ping' });
    clearTimeout(state.pongTimer);
    state.pongTimer = setTimeout(() => {
      try {
        state.ws?.close();
      } catch {
        // Ignore.
      }
    }, 10_000);
  }, 20_000);
}

function stopHeartbeat() {
  clearInterval(state.heartbeatTimer);
  clearTimeout(state.pongTimer);
  state.heartbeatTimer = null;
  state.pongTimer = null;
}

function sendPendingAuth() {
  if (!state.pendingAuth || state.authInFlight) return;
  if (send(state.pendingAuth)) state.authInFlight = true;
}

function submitAuth(auth) {
  if (state.authInFlight) return;
  state.ended = false;
  state.superseded = false;
  state.pendingAuth = auth;

  if (state.ws?.readyState === WebSocket.OPEN) {
    sendPendingAuth();
    if (!state.clockSynced) startClockRetry(state.ws);
  } else {
    connect();
  }
}

function onMessage(ws, event) {
  if (state.ws !== ws) return;

  let message;
  try {
    message = JSON.parse(event.data);
  } catch {
    return;
  }
  if (!message || typeof message.type !== 'string') return;

  switch (message.type) {
    case 'timesync': {
      // Capture the receive time first, then the send time.
      const t2 = Date.now();
      const t3 = Date.now();
      send({ type: 'timesync', id: message.id, t2, t3 });
      return;
    }
    case 'clock':
      state.clockSynced = true;
      stopClockRetry();
      render();
      return;
    case 'hello':
    case 'pong':
      clearTimeout(state.pongTimer);
      state.pongTimer = null;
      return;
    case 'welcome':
      handleWelcome(message);
      return;
    case 'state':
      handleState(message);
      return;
    case 'buzzAccepted':
      handleBuzzAccepted(message);
      return;
    case 'buzzRejected':
      handleBuzzRejected(message);
      return;
    case 'error':
      handleError(message);
      return;
    case 'kicked':
      handleKicked(message);
      return;
    case 'superseded':
      handleSuperseded(message);
      return;
    case 'ended':
      handleEnded(message);
      return;
    default:
      return;
  }
}

/* ---------- server messages ---------- */

function handleWelcome(message) {
  state.pendingAuth = null;
  state.authInFlight = false;
  state.ended = false;
  state.superseded = false;

  state.role = message.role;
  state.code = message.code;
  state.playerId = message.playerId;
  state.room = message.state;
  state.lastRoundId = message.state?.roundId ?? null;
  state.localBuzzRound = null;
  state.reconnectAttempt = 0;

  const ownPlayer = message.state?.players?.find((player) => player.id === state.playerId);
  const name = ownPlayer?.name || '';

  if (state.role === 'host') {
    storage.set(LAST_HOST_STORAGE, state.code);
    els.hostCodeInput.value = state.code;
    clearCodeFromUrl();
    showView('host');
  } else {
    storage.set(NAME_STORAGE, name);
    storage.set(
      LAST_PLAYER_STORAGE,
      JSON.stringify({
        code: state.code,
        name
      })
    );
    els.joinCode.value = state.code;
    setCodeInUrl(state.code);
    showView('player');
  }

  setStatus('open');
  render();
  keepAwake();
}

function handleState(message) {
  if (!state.role) return;
  state.room = message;
  if (message.roundId !== state.lastRoundId) {
    state.lastRoundId = message.roundId;
    state.localBuzzRound = null;
  }
  render();
}

function handleBuzzAccepted() {
  toast('Buzz recorded');
  navigator.vibrate?.(35);
}

function handleBuzzRejected(message) {
  if (message.reason !== 'already-buzzed') {
    state.localBuzzRound = null;
  }
  if (message.reason === 'clock-syncing') {
    state.clockSynced = false;
    send({ type: 'clock-sync' });
    if (state.ws) startClockRetry(state.ws);
  }
  toast(message.message || 'Buzz rejected.', { error: true });
  render();
}

function handleError(message) {
  if (message.code === 'already-in-room') {
    state.authInFlight = false;
    state.pendingAuth = null;
    toast(message.message || 'Already in a session.', { error: true });
    return;
  }

  toast(message.message || 'Something went wrong.', { error: true });
  if (!message.fatal) return;

  const code =
    normalizeCode(state.pendingAuth?.code) ||
    normalizeCode(state.code) ||
    normalizeCode(els.joinCode.value) ||
    normalizeCode(els.hostCodeInput.value);
  const role =
    state.role ||
    state.pendingAuth?.role ||
    (state.pendingAuth?.type === 'host'
      ? 'host'
      : state.pendingAuth?.type === 'join'
        ? 'player'
        : '');

  state.authInFlight = false;
  state.pendingAuth = null;

  if (role === 'host') {
    if (normalizeCode(storage.get(LAST_HOST_STORAGE)) === code) {
      storage.del(LAST_HOST_STORAGE);
    }
  }
  if (role === 'player' && code) {
    const last = readJson(LAST_PLAYER_STORAGE);
    if (last?.code === code) storage.del(LAST_PLAYER_STORAGE);
  }

  clearIdentity();

  if (code) {
    els.joinCode.value = code;
    els.hostCodeInput.value = code;
  }
  updateLandingDefaults();
  showView('landing');
  setStatus(state.ws?.readyState === WebSocket.OPEN ? 'open' : 'closed');
}

function handleKicked(message) {
  const code = state.code;
  if (code) {
    const last = readJson(LAST_PLAYER_STORAGE);
    if (last?.code === code) storage.del(LAST_PLAYER_STORAGE);
  }

  clearIdentity();
  state.ended = true;
  updateLandingDefaults();
  showView('landing');
  clearCodeFromUrl();
  setStatus('closed');
  toast(message.message || 'You were removed from the session.', { error: true });
}

function handleSuperseded(message) {
  state.superseded = true;
  clearIdentity();
  updateLandingDefaults();
  showView('landing');
  clearCodeFromUrl();
  setStatus('closed');
  toast(message.message || 'This session was opened elsewhere.', { error: true });
}

function handleEnded(message) {
  const code = state.code;
  const role = state.role;

  if (role === 'host') {
    if (normalizeCode(storage.get(LAST_HOST_STORAGE)) === code) {
      storage.del(LAST_HOST_STORAGE);
    }
  }
  if (role === 'player' && code) {
    const last = readJson(LAST_PLAYER_STORAGE);
    if (last?.code === code) storage.del(LAST_PLAYER_STORAGE);
  }

  clearIdentity();
  state.ended = true;
  updateLandingDefaults();
  showView('landing');
  clearCodeFromUrl();
  setStatus('closed');

  if (message.reason === 'expired') {
    toast('This session expired.', { error: true });
  } else {
    toast('The host ended the session.', { error: true });
  }
}

function clearIdentity() {
  stopClockRetry();
  releaseWakeLock();
  state.role = null;
  state.code = null;
  state.playerId = null;
  state.room = null;
  state.lastRoundId = null;
  state.localBuzzRound = null;
  state.pendingAuth = null;
  state.authInFlight = false;
}

/* ---------- rendering ---------- */

function render() {
  if (!state.room) return;
  if (state.role === 'host') renderHost();
  else if (state.role === 'player') renderPlayer();
}

function renderPlayer() {
  const room = state.room;
  const ownPlayer = room.players.find((player) => player.id === state.playerId);
  const ownBuzz = room.buzzes.find((buzz) => buzz.playerId === state.playerId);
  const canBuzz =
    !room.locked &&
    !ownBuzz &&
    state.localBuzzRound !== room.roundId &&
    state.status === 'open' &&
    state.clockSynced &&
    !state.authInFlight;

  els.playerCode.textContent = room.code;
  els.playerName.textContent = ownPlayer?.name || '—';
  const onlinePlayers = room.players.filter((player) => player.connected).length;
  els.playerCount.textContent = `${
    room.hostConnected ? 'Host online' : 'Host offline'
  } · ${onlinePlayers}/${room.players.length} online · ${room.buzzes.length} buzzed`;
  els.playerHostStatus.textContent = room.hostConnected ? 'Online' : 'Offline';
  els.playerHostStatus.className = room.hostConnected ? 'presence-online' : 'presence-offline';

  if (ownBuzz) {
    setPill(els.playerState, `Buzzed #${ownBuzz.rank}`, 'buzzed');
  } else if (room.locked) {
    setPill(els.playerState, 'Locked', 'locked');
  } else {
    setPill(els.playerState, 'Open', 'open');
  }

  els.buzzBtn.classList.toggle('open', canBuzz);
  els.buzzBtn.classList.toggle('buzzed', Boolean(ownBuzz));
  els.buzzBtn.disabled = !canBuzz;

  const label = els.buzzBtn.querySelector('.buzz-label');
  if (ownBuzz) {
    label.textContent = `#${ownBuzz.rank}`;
    els.buzzHint.textContent =
      ownBuzz.rank === 1
        ? 'First buzz'
        : `+${formatDelta(ownBuzz.sinceFirstMs)} after the first`;
  } else if (room.locked) {
    label.textContent = 'LOCKED';
    els.buzzHint.textContent = 'Waiting for the host…';
  } else if (state.status !== 'open') {
    label.textContent = 'OFFLINE';
    els.buzzHint.textContent = 'Reconnecting…';
  } else if (!state.clockSynced) {
    label.textContent = 'SYNCING';
    els.buzzHint.textContent = 'Checking clock…';
  } else {
    label.textContent = 'BUZZ';
    els.buzzHint.textContent = 'Tap once';
  }

  if (ownBuzz) {
    const tz = ownBuzz.tz || localTimeZone();
    const clicked = formatTimeInZone(ownBuzz.clickServer, tz);
    if (ownBuzz.rank === 1) {
      els.playerResult.textContent = `You were first — clicked at ${clicked} (${tz}).`;
    } else {
      els.playerResult.textContent = `You buzzed ${ordinal(
        ownBuzz.rank
      )} — +${formatDelta(ownBuzz.sinceFirstMs)} after the first — clicked at ${clicked} (${tz}).`;
    }
  } else if (!room.locked && !state.clockSynced) {
    els.playerResult.textContent = 'Syncing the clock before buzzers open…';
  } else if (!room.locked) {
    els.playerResult.textContent = 'Buzzers are open. Tap when you know it.';
  } else {
    els.playerResult.textContent = '';
  }

  renderCombined(els.playerRankList, { allowKick: false });
  updateBanner();
}

function renderHost() {
  const room = state.room;
  const online = room.players.filter((player) => player.connected).length;

  els.hostCode.textContent = room.code;
  els.hostCount.textContent = String(room.players.length);

  if (room.locked) {
    setPill(els.hostState, 'Locked', 'locked');
    els.hostLockBtn.textContent = 'Unlock buzzers';
  } else {
    setPill(els.hostState, 'Open', 'open');
    els.hostLockBtn.textContent = 'Lock buzzers';
  }

  els.hostPlayerHint.textContent = `${
    room.hostConnected ? 'Host online' : 'Host offline'
  } · ${online}/${room.players.length} online · ${room.buzzes.length} buzzed`;
  renderCombined(els.hostRankList, { allowKick: true });
}

function setPill(element, text, type) {
  element.textContent = text;
  element.className = `status-pill ${type}`;
}

function renderCombined(container, { allowKick }) {
  const room = state.room;
  container.replaceChildren();

  const buzzedIds = new Set(room.buzzes.map((buzz) => buzz.playerId));
  const waiting = room.players
    .filter((player) => !buzzedIds.has(player.id))
    .sort((a, b) => a.name.localeCompare(b.name));

  if (room.buzzes.length === 0 && waiting.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'rank-empty';
    empty.textContent = allowKick
      ? 'No players yet — share the invite link.'
      : 'No other players yet.';
    container.append(empty);
    return;
  }

  const appendKick = (item, player) => {
    if (!allowKick) return;
    const kick = document.createElement('button');
    kick.type = 'button';
    kick.className = 'kick-btn';
    kick.dataset.playerId = player.id;
    kick.textContent = 'Kick';
    kick.setAttribute('aria-label', `Kick ${player.name}`);
    item.append(kick);
  };

  for (const buzz of room.buzzes) {
    const player = room.players.find((candidate) => candidate.id === buzz.playerId);
    const connected = Boolean(player?.connected);
    const own = buzz.playerId === state.playerId;

    const item = document.createElement('li');
    item.className = 'rank-row buzzed';
    item.dataset.rank = String(buzz.rank);
    if (own) item.classList.add('own');
    if (!connected) item.classList.add('offline');
    if (allowKick) item.classList.add('with-kick');

    const number = document.createElement('span');
    number.className = 'rank-number';
    number.textContent = String(buzz.rank);

    const main = document.createElement('div');
    main.className = 'rank-main';

    const nameLine = document.createElement('div');
    nameLine.className = 'rank-name-line';
    const dot = document.createElement('span');
    dot.className = `presence-dot ${connected ? 'online' : 'offline'}`;
    dot.setAttribute('aria-hidden', 'true');
    const name = document.createElement('span');
    name.className = 'rank-name';
    name.textContent = own ? `${buzz.name} (you)` : buzz.name;
    nameLine.append(dot, name);

    const tz = buzz.tz || localTimeZone();
    const time = document.createElement('span');
    time.className = 'rank-time';
    time.textContent = `${formatTimeInZone(buzz.clickServer, tz)} · ${tz}${
      connected ? '' : ' · reconnecting'
    }`;

    main.append(nameLine, time);

    const delta = document.createElement('span');
    delta.className = 'rank-delta';
    if (buzz.rank === 1) {
      delta.classList.add('first');
      delta.textContent = 'first';
      delta.title = 'First buzz';
    } else {
      delta.textContent = `+${formatDelta(buzz.sinceFirstMs)}`;
      delta.title = 'Time after the first buzz';
    }

    item.append(number, main, delta);
    if (player) appendKick(item, player);
    container.append(item);
  }

  for (const player of waiting) {
    const own = player.id === state.playerId;

    const item = document.createElement('li');
    item.className = 'rank-row not-buzzed';
    if (own) item.classList.add('own');
    if (!player.connected) item.classList.add('offline');
    if (allowKick) item.classList.add('with-kick');

    const number = document.createElement('span');
    number.className = 'rank-number empty-rank';
    number.textContent = '—';

    const main = document.createElement('div');
    main.className = 'rank-main';

    const nameLine = document.createElement('div');
    nameLine.className = 'rank-name-line';
    const dot = document.createElement('span');
    dot.className = `presence-dot ${player.connected ? 'online' : 'offline'}`;
    dot.setAttribute('aria-hidden', 'true');
    const name = document.createElement('span');
    name.className = 'rank-name';
    name.textContent = own ? `${player.name} (you)` : player.name;
    nameLine.append(dot, name);

    const time = document.createElement('span');
    time.className = 'rank-time';
    time.textContent = player.connected ? 'waiting to buzz' : 'reconnecting';

    main.append(nameLine, time);

    const status = document.createElement('span');
    status.className = 'rank-status';
    if (!player.connected) status.classList.add('offline');
    status.textContent = player.connected ? 'waiting' : 'reconnecting';

    item.append(number, main, status);
    appendKick(item, player);
    container.append(item);
  }
}

/* ---------- actions ---------- */

function canBuzz() {
  const room = state.room;
  if (state.role !== 'player' || !room) return false;
  if (room.locked) return false;
  if (state.status !== 'open') return false;
  if (state.localBuzzRound === room.roundId) return false;
  return !room.buzzes.some((buzz) => buzz.playerId === state.playerId);
}

function triggerBuzz() {
  if (!canBuzz()) return;

  const room = state.room;
  const clickAt = Date.now();
  state.localBuzzRound = room.roundId;

  els.buzzBtn.classList.add('pressed');
  setTimeout(() => els.buzzBtn.classList.remove('pressed'), 130);

  render();
  const sent = send({
    type: 'buzz',
    roundId: room.roundId,
    clickAt,
    tz: localTimeZone()
  });

  if (!sent) state.localBuzzRound = null;
}

async function leaveRoom() {
  const confirmed = await confirmAction({
    title: 'Leave this room?',
    message:
      'Your seat is kept briefly. You can rejoin with the same browser and room code.',
    confirmLabel: 'Leave room'
  });
  if (!confirmed) return;

  const code = state.code;
  const ws = state.ws;

  if (ws) {
    ws.__buzzerIntentional = true;
    try {
      ws.close();
    } catch {
      // Ignore.
    }
  }

  state.ws = null;
  stopHeartbeat();
  clearIdentity();
  state.ended = false;
  state.superseded = false;

  if (code) els.joinCode.value = code;
  updateLandingDefaults();
  showView('landing');
  clearCodeFromUrl();
  setStatus('closed');

  setTimeout(() => connect(), 60);
}

async function leaveHostView() {
  const confirmed = await confirmAction({
    title: 'Leave host view?',
    message:
      'The room stays open. Players will see the host as offline until you return with the same browser and room code.',
    confirmLabel: 'Leave view'
  });
  if (!confirmed) return;

  const code = state.code;
  const ws = state.ws;

  if (ws) {
    ws.__buzzerIntentional = true;
    try {
      ws.close();
    } catch {
      // Ignore.
    }
  }

  state.ws = null;
  stopHeartbeat();
  clearIdentity();
  state.ended = false;
  state.superseded = false;

  if (code) els.hostCodeInput.value = code;
  updateLandingDefaults();
  showView('landing');
  setStatus('closed');

  setTimeout(() => connect(), 60);
}

async function endSession() {
  const confirmed = await confirmAction({
    title: 'End this session?',
    message: 'This closes the room for everyone and cannot be undone.',
    confirmLabel: 'End session',
    danger: true
  });
  if (!confirmed) return;
  send({ type: 'hostAction', action: 'end' });
}

/* ---------- boot ---------- */

els.joinForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const code = normalizeCode(els.joinCode.value);
  const name = els.joinName.value.trim();

  if (code.length !== 6) {
    toast('Room codes are exactly 6 digits.', { error: true });
    els.joinCode.focus();
    return;
  }
  if (!name) {
    toast('Enter your name first.', { error: true });
    els.joinName.focus();
    return;
  }

  storage.set(NAME_STORAGE, name);
  submitAuth({ type: 'join', code, name });
});

els.hostForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const code = normalizeCode(els.hostCodeInput.value);
  if (code.length !== 6) {
    toast('Enter a 6-digit room code to host.', { error: true });
    els.hostCodeInput.focus();
    return;
  }
  submitAuth({ type: 'host', code });
});

els.resumePlayerBtn.addEventListener('click', () => {
  const last = readJson(LAST_PLAYER_STORAGE);
  if (!last?.code) return;
  submitAuth({
    type: 'resume',
    role: 'player',
    code: last.code
  });
});

els.buzzBtn.addEventListener('pointerdown', (event) => {
  if (event.pointerType === 'mouse' && event.button !== 0) return;
  event.preventDefault();
  triggerBuzz();
});

els.buzzBtn.addEventListener('keydown', (event) => {
  if (event.key !== ' ' && event.key !== 'Enter') return;
  event.preventDefault();
  triggerBuzz();
});

els.leaveBtn.addEventListener('click', leaveRoom);
els.hostLeaveBtn.addEventListener('click', leaveHostView);
els.hostEndBtn.addEventListener('click', endSession);

els.hostLockBtn.addEventListener('click', () => {
  if (!state.room) return;
  send({
    type: 'hostAction',
    action: state.room.locked ? 'unlock' : 'lock'
  });
});

els.hostNewRoundBtn.addEventListener('click', () => {
  send({ type: 'hostAction', action: 'newRound' });
});

els.hostLinkBtn.addEventListener('click', () => {
  if (!state.code) return;
  copyText(inviteUrl(state.code), 'Invite link');
});

els.hostRankList.addEventListener('click', async (event) => {
  const button = event.target.closest('.kick-btn');
  if (!button) return;
  const playerId = button.dataset.playerId;
  if (!playerId) return;

  const player = state.room?.players.find((candidate) => candidate.id === playerId);
  const confirmed = await confirmAction({
    title: `Remove ${player?.name || 'this player'}?`,
    message: 'They can join again with the same room code.',
    confirmLabel: 'Remove player',
    danger: true
  });
  if (!confirmed) return;

  send({ type: 'hostAction', action: 'kick', playerId });
});

els.playerBanner.addEventListener('click', retryNow);

window.addEventListener('online', retryNow);
window.addEventListener('focus', keepAwake);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    retryNow();
    keepAwake();
  }
});

function boot() {
  const params = new URLSearchParams(location.search);
  const code = normalizeCode(params.get('code'));
  const savedName = storage.get(NAME_STORAGE) || '';

  els.joinName.value = savedName;
  updateLandingDefaults();

  if (code) {
    els.joinCode.value = code;
    const lastPlayer = readJson(LAST_PLAYER_STORAGE);
    if (lastPlayer?.code === code) {
      state.pendingAuth = {
        type: 'resume',
        role: 'player',
        code
      };
      connect();
      return;
    }
    showView('landing');
    connect();
    return;
  }

  const lastHost = normalizeCode(storage.get(LAST_HOST_STORAGE));
  if (lastHost.length === 6) {
    state.pendingAuth = { type: 'resume', role: 'host', code: lastHost };
    connect();
    return;
  }

  els.joinCode.value = '';
  showView('landing');
  connect();
}

boot();
