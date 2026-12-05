// Control remoto: ajusta la cámara del teléfono desde otro navegador, sin recibir video.
import { parseRouteParams, getPeerConfig } from './config.js';
import { renderSensorControls, formatCapabilityLabel } from './sensorui.js';
import {
  REMOTE_PROTOCOL_VERSION,
  MAX_BYTES_TO_CONTROLLER,
  createPatchSender,
  parseIncoming,
} from './remote.js';

const $ = (id) => document.getElementById(id);

const RETRY_MS = 2500;
const SLOW_RETRY_MS = 6000;
const PING_EVERY_MS = 4000;
const DEAD_AFTER_MS = 14000;
const HELLO_TIMEOUT_MS = 9000;

const st = {
  roomId: '',
  password: '',
  peer: null,
  peerOpen: false,
  conn: null,
  caps: null,
  capsKey: '',
  view: {},
  live: {},
  connected: false,
  fatal: false,
  errorShown: false,
  slowRetry: false,
  retryTimer: null,
  helloTimer: null,
  pingTimer: null,
  pingSeq: 0,
  pingSent: new Map(),
  lastPongAt: 0,
  noteTimer: null,
};

function setStatus(kind, text) {
  const dot = $('status-indicator');
  if (dot) {
    dot.classList.remove('status-dot--init', 'status-dot--ready', 'status-dot--streaming', 'status-dot--error');
    dot.classList.add(`status-dot--${['init', 'ready', 'streaming', 'error'].includes(kind) ? kind : 'init'}`);
  }
  const label = $('status-text');
  if (label) label.textContent = text;
}

function showError(text) {
  const el = $('remote-error');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('hidden', !text);
}

function showNote(text, ms = 4500) {
  const el = $('remote-note');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('hidden', !text);
  clearTimeout(st.noteTimer);
  if (text) st.noteTimer = setTimeout(() => showNote(''), ms);
}

function setOnline(on) {
  st.connected = on;
  const container = $('sensor-controls-container');
  if (container) container.classList.toggle('remote-offline', !on);
}

function send(msg) {
  const c = st.conn;
  if (!c || !c.open) return false;
  try {
    c.send(msg);
    return true;
  } catch (_) {
    return false;
  }
}

// Un slider arrastrado genera muchos cambios: se agrupan y se envía el último cada 80 ms
const sender = createPatchSender((patch) => send({ t: 'set', patch }), { intervalMs: 80 });

function render() {
  if (!st.caps) return;
  renderSensorControls(
    st.caps,
    st.view,
    (key, value) => sender.set({ [key]: value }),
    (modeKey, value) => sender.set({ [modeKey]: value }),
    st.live,
    $('sensor-controls-container')
  );
}

function fillBitrate(list, current) {
  const sel = $('remote-bitrate-select');
  if (!sel) return;
  if (Array.isArray(list) && list.length > 0) {
    sel.innerHTML = '';
    list.forEach((kbps) => {
      const opt = document.createElement('option');
      opt.value = String(kbps);
      opt.textContent = `${kbps} kbps`;
      sel.appendChild(opt);
    });
  }
  if (typeof current === 'number') sel.value = String(current);
}

function showPasswordPanel() {
  const panel = $('password-panel');
  if (panel) panel.classList.remove('hidden');
  const input = $('remote-password-input');
  if (input) input.focus();
}

// ---------- Latencia y detección de conexión muerta ----------
function pingOnce() {
  const now = performance.now();
  if (now - st.lastPongAt > DEAD_AFTER_MS) {
    dropConnection();
    return;
  }
  st.pingSeq += 1;
  st.pingSent.set(st.pingSeq, now);
  if (st.pingSent.size > 20) st.pingSent.delete(st.pingSent.keys().next().value);
  send({ t: 'ping', n: st.pingSeq });
}

function startPing() {
  stopPing();
  st.lastPongAt = performance.now();
  pingOnce();
  st.pingTimer = setInterval(pingOnce, PING_EVERY_MS);
}

function stopPing() {
  if (st.pingTimer !== null) {
    clearInterval(st.pingTimer);
    st.pingTimer = null;
  }
  st.pingSent.clear();
}

// ---------- Conexión y reconexión ----------
function scheduleRetry(ms) {
  clearTimeout(st.retryTimer);
  st.retryTimer = setTimeout(connectNow, ms);
}

function connectNow() {
  clearTimeout(st.retryTimer);
  if (!st.roomId || st.fatal) return;
  if (!st.password) {
    showPasswordPanel();
    return;
  }
  if (!st.peer || st.peer.destroyed) createPeer();
  else if (st.peerOpen) dial();
}

function closeConn() {
  clearTimeout(st.helloTimer);
  const c = st.conn;
  st.conn = null;
  if (c) {
    try {
      c.close();
    } catch (_) {}
  }
}

function dropConnection() {
  closeConn();
  handleDisconnected();
}

function handleDisconnected() {
  stopPing();
  sender.cancel();
  setOnline(false);
  if (!st.errorShown) setStatus('init', 'Reconectando…');
  if (!st.fatal) scheduleRetry(st.slowRetry ? SLOW_RETRY_MS : RETRY_MS);
}

function dial() {
  if (!st.peer || !st.peerOpen || st.fatal) return;
  if (!st.password) {
    showPasswordPanel();
    return;
  }
  closeConn();
  st.errorShown = false;
  setStatus('init', 'Conectando con el teléfono…');
  const conn = st.peer.connect(st.roomId, {
    serialization: 'json',
    reliable: true,
    metadata: { role: 'control', password: st.password, v: REMOTE_PROTOCOL_VERSION },
  });
  st.conn = conn;
  st.helloTimer = setTimeout(() => {
    if (st.conn === conn && !st.connected) dropConnection();
  }, HELLO_TIMEOUT_MS);
  conn.on('data', (data) => {
    if (st.conn === conn) onData(data);
  });
  conn.on('close', () => {
    if (st.conn === conn) {
      st.conn = null;
      handleDisconnected();
    }
  });
  conn.on('error', () => {
    if (st.conn === conn) dropConnection();
  });
}

function createPeer() {
  if (typeof window.Peer !== 'function') {
    setStatus('error', 'PeerJS no está cargado');
    showError('No se pudo cargar PeerJS. Revisa tu conexión a internet.');
    return;
  }
  const peer = new window.Peer(getPeerConfig());
  st.peer = peer;
  st.peerOpen = false;
  peer.on('open', () => {
    if (st.peer !== peer) return;
    st.peerOpen = true;
    if (!st.conn || !st.conn.open) dial();
  });
  peer.on('disconnected', () => {
    if (st.peer !== peer) return;
    st.peerOpen = false;
    try {
      peer.reconnect();
    } catch (_) {}
  });
  peer.on('close', () => {
    if (st.peer !== peer) return;
    st.peer = null;
    st.peerOpen = false;
    closeConn();
    handleDisconnected();
  });
  peer.on('error', (err) => {
    if (st.peer !== peer) return;
    if (err && err.type === 'peer-unavailable') {
      closeConn();
      stopPing();
      setOnline(false);
      st.errorShown = true;
      setStatus('error', 'Teléfono no encontrado');
      showError('No encuentro el teléfono en esa sala. ¿Está abierta la app y es correcto el ID?');
      scheduleRetry(SLOW_RETRY_MS);
      return;
    }
    closeConn();
    handleDisconnected();
  });
}

// ---------- Mensajes del teléfono ----------
function onData(data) {
  const msg = parseIncoming(data, {
    maxBytes: MAX_BYTES_TO_CONTROLLER,
    allowed: ['hello', 'state', 'pong', 'error', 'bye'],
  });
  if (!msg) return;

  switch (msg.t) {
    case 'hello': {
      clearTimeout(st.helloTimer);
      st.caps = msg.caps && typeof msg.caps === 'object' ? msg.caps : {};
      const key = JSON.stringify(st.caps);
      if (key !== st.capsKey) {
        const container = $('sensor-controls-container');
        if (container) container.innerHTML = '';
        st.capsKey = key;
      }
      st.view = msg.view || {};
      st.live = msg.live || {};
      const cam = msg.camera || {};
      if ($('remote-camera')) $('remote-camera').textContent = cam.label || '--';
      if ($('remote-resolution')) $('remote-resolution').textContent = cam.resolution || '--';
      fillBitrate(msg.bitrateList, msg.bitrateKbps);
      st.errorShown = false;
      st.slowRetry = false;
      showError('');
      setOnline(true);
      setStatus('streaming', 'Conectado');
      startPing();
      render();
      break;
    }
    case 'state': {
      st.view = msg.view || {};
      st.live = msg.live || {};
      if (typeof msg.bitrateKbps === 'number') fillBitrate(null, msg.bitrateKbps);
      if (Array.isArray(msg.rejected) && msg.rejected.length > 0) {
        showNote(`El teléfono no aplicó: ${msg.rejected.map((k) => formatCapabilityLabel(String(k))).join(', ')}`);
      }
      render();
      break;
    }
    case 'pong': {
      const t0 = st.pingSent.get(msg.n);
      st.lastPongAt = performance.now();
      if (t0 !== undefined) {
        st.pingSent.delete(msg.n);
        const rtt = $('remote-rtt');
        if (rtt) rtt.textContent = `${Math.round(st.lastPongAt - t0)} ms`;
      }
      break;
    }
    case 'error': {
      const text = typeof msg.message === 'string' && msg.message ? msg.message.slice(0, 160) : 'Error del teléfono';
      st.errorShown = true;
      setOnline(false);
      showError(text);
      setStatus('error', text);
      if (msg.code === 'BAD_PASSWORD') {
        st.fatal = true;
        showPasswordPanel();
      } else if (msg.code === 'NEEDS_PASSWORD' || msg.code === 'BAD_MESSAGE') {
        st.fatal = true;
      } else {
        // DISABLED o BUSY: se reintenta despacio, por si el usuario lo activa después
        st.slowRetry = true;
      }
      break;
    }
    default:
      break;
  }
}

// ---------- Arranque ----------
function boot() {
  const route = parseRouteParams(window.location.search);
  st.roomId = route.roomId || '';
  st.password = route.password || '';
  setOnline(false);

  $('password-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const value = $('remote-password-input').value;
    if (!value) return;
    st.password = value;
    st.fatal = false;
    st.errorShown = false;
    st.slowRetry = false;
    $('password-panel').classList.add('hidden');
    showError('');
    connectNow();
  });
  $('resync-btn').addEventListener('click', () => {
    if (!send({ t: 'sync' })) showNote('Sin conexión con el teléfono.');
  });
  $('remote-bitrate-select').addEventListener('change', (e) => {
    send({ t: 'bitrate', kbps: Number(e.target.value) });
  });

  if (!st.roomId) {
    st.errorShown = true;
    setStatus('error', 'Falta el ID de sala');
    showError('Falta el parámetro ?id=SALA en la URL.');
    return;
  }
  setStatus('init', 'Iniciando…');
  connectNow();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();