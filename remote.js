// Protocolo del control remoto. Solo funciones puras: sin DOM ni PeerJS, fáciles de probar.

export const REMOTE_PROTOCOL_VERSION = 1;
export const MAX_CONTROLLERS = 3;
export const MAX_PATCH_KEYS = 12;
export const MAX_BYTES_TO_PHONE = 2048;
export const MAX_BYTES_TO_CONTROLLER = 16384;

// Claves de la cámara que NUNCA se controlan a distancia ni se dibujan como sensores:
// cambiarlas reabre la cámara o corta la transmisión.
export const NON_SENSOR_KEYS = new Set([
  'deviceId',
  'groupId',
  'width',
  'height',
  'frameRate',
  'aspectRatio',
  'facingMode',
  'resizeMode',
]);

export const REMOTE_ERRORS = {
  DISABLED: 'El control remoto está desactivado en el teléfono.',
  NEEDS_PASSWORD: 'El control remoto exige una clave: define una en el teléfono.',
  BAD_PASSWORD: 'Clave incorrecta.',
  BUSY: 'Ya hay demasiados controles conectados.',
  BAD_MESSAGE: 'Conexión no reconocida.',
};

function deny(code) {
  return { ok: false, code, message: REMOTE_ERRORS[code] || code };
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Decide si un control puede conectarse. El control remoto exige clave: sin ella, nadie entra.
export function checkRemoteAccess({
  enabled,
  expectedPassword,
  providedPassword,
  activeCount = 0,
  maxControllers = MAX_CONTROLLERS,
} = {}) {
  if (!enabled) return deny('DISABLED');
  const expected = typeof expectedPassword === 'string' ? expectedPassword : '';
  if (expected.length === 0) return deny('NEEDS_PASSWORD');
  const provided = typeof providedPassword === 'string' ? providedPassword : '';
  if (!safeEqual(provided, expected)) return deny('BAD_PASSWORD');
  if (activeCount >= maxControllers) return deny('BUSY');
  return { ok: true };
}

// Solo se permiten claves que la cámara activa declara en sus capacidades
export function isRemoteKeyAllowed(key, capabilities) {
  return (
    typeof key === 'string' &&
    key !== '__proto__' &&
    !NON_SENSOR_KEYS.has(key) &&
    Boolean(capabilities) &&
    typeof capabilities === 'object' &&
    Object.prototype.hasOwnProperty.call(capabilities, key)
  );
}

// El valor debe ser del tipo que la cámara declara para esa clave:
// modos → uno de sus valores; rangos → número; interruptores → booleano.
function valueMatchesCapability(value, cap) {
  if (Array.isArray(cap)) return typeof value === 'string' && cap.includes(value);
  if (typeof cap === 'boolean') return typeof value === 'boolean';
  if (cap && typeof cap === 'object') {
    return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1e7;
  }
  return false;
}

// Filtra lo que pide un control. Los rangos los recorta después el motor de sensores.
export function sanitizeRemotePatch(patch, capabilities) {
  const clean = {};
  const dropped = [];
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { patch: clean, dropped: ['(formato)'] };
  }
  let entries = Object.entries(patch);
  if (entries.length > MAX_PATCH_KEYS) {
    dropped.push('(demasiadas claves)');
    entries = entries.slice(0, MAX_PATCH_KEYS);
  }
  for (const [key, value] of entries) {
    if (!isRemoteKeyAllowed(key, capabilities)) {
      dropped.push(key);
      continue;
    }
    if (!valueMatchesCapability(value, capabilities[key])) {
      dropped.push(key);
      continue;
    }
    clean[key] = value;
  }
  return { patch: clean, dropped };
}

const KNOWN_TYPES = new Set(['hello', 'state', 'set', 'bitrate', 'sync', 'ping', 'pong', 'error', 'bye']);

// Valida un mensaje entrante: forma, tipo permitido y tamaño
export function parseIncoming(data, { maxBytes = MAX_BYTES_TO_PHONE, allowed = null } = {}) {
  let obj = data;
  if (typeof data === 'string') {
    if (data.length > maxBytes) return null;
    try {
      obj = JSON.parse(data);
    } catch (_) {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  if (typeof obj.t !== 'string' || !KNOWN_TYPES.has(obj.t)) return null;
  if (Array.isArray(allowed) && !allowed.includes(obj.t)) return null;
  let size = 0;
  try {
    size = JSON.stringify(obj).length;
  } catch (_) {
    return null;
  }
  if (size > maxBytes) return null;
  return obj;
}

// Cubo de fichas: limita cuántos mensajes por segundo acepta una conexión
export function createRateLimiter({ ratePerSec = 40, burst = 60 } = {}, now = () => Date.now()) {
  let tokens = burst;
  let last = now();
  return {
    allow() {
      const t = now();
      tokens = Math.min(burst, tokens + ((t - last) / 1000) * ratePerSec);
      last = t;
      if (tokens >= 1) {
        tokens -= 1;
        return true;
      }
      return false;
    },
  };
}

// Agrupa cambios rápidos (un slider arrastrado) y envía el último, como mucho cada `intervalMs`
export function createPatchSender(send, opts = {}) {
  const {
    intervalMs = 80,
    now = () => Date.now(),
    setT = (fn, ms) => setTimeout(fn, ms),
    clearT = (id) => clearTimeout(id),
  } = opts;
  let pending = {};
  let timer = null;
  let last = -Infinity;

  const flush = () => {
    if (timer !== null) {
      clearT(timer);
      timer = null;
    }
    if (Object.keys(pending).length === 0) return false;
    const patch = pending;
    pending = {};
    last = now();
    send(patch);
    return true;
  };

  return {
    set(patch) {
      Object.assign(pending, patch);
      if (timer !== null) return;
      const wait = intervalMs - (now() - last);
      if (wait <= 0) flush();
      else timer = setT(() => { timer = null; flush(); }, wait);
    },
    flush,
    cancel() {
      if (timer !== null) {
        clearT(timer);
        timer = null;
      }
      pending = {};
    },
  };
}

// Capacidades que se envían al control: solo sensores, sin identificadores del dispositivo
export function redactCapabilities(capabilities) {
  const out = {};
  if (!capabilities || typeof capabilities !== 'object') return out;
  for (const [key, cap] of Object.entries(capabilities)) {
    if (NON_SENSOR_KEYS.has(key) || key === '__proto__') continue;
    out[key] = cap;
  }
  return out;
}

export function pickSensorValues(source, capabilities) {
  const out = {};
  if (!source || typeof source !== 'object') return out;
  for (const key of Object.keys(redactCapabilities(capabilities))) {
    const v = source[key];
    if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') out[key] = v;
  }
  return out;
}

export function buildHello({ capabilities, view, live, cameraLabel, resolution, bitrateKbps, bitrateList }) {
  return {
    t: 'hello',
    v: REMOTE_PROTOCOL_VERSION,
    caps: redactCapabilities(capabilities),
    view: pickSensorValues(view, capabilities),
    live: pickSensorValues(live, capabilities),
    camera: { label: String(cameraLabel || '').slice(0, 80), resolution: String(resolution || '') },
    bitrateKbps,
    bitrateList: Array.isArray(bitrateList) ? bitrateList : [],
  };
}

export function buildState({ capabilities, view, live, bitrateKbps, rejected }) {
  return {
    t: 'state',
    view: pickSensorValues(view, capabilities),
    live: pickSensorValues(live, capabilities),
    bitrateKbps,
    rejected: Array.isArray(rejected) ? rejected.slice(0, 12) : [],
  };
}