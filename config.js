const ROOM_ID_STORAGE_KEY = 'obs_p2p_webcam_room_id_v2_1';

const DEFAULT_STUN_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

const RESOLUTION_PRESETS = [
  { id: '480p-16x9', label: '854x480 (16:9)', width: 854, height: 480, orientation: '16:9' },
  { id: '480p-9x16', label: '480x854 (9:16)', width: 480, height: 854, orientation: '9:16' },
  { id: '720p-16x9', label: '1280x720 (16:9)', width: 1280, height: 720, orientation: '16:9' },
  { id: '720p-9x16', label: '720x1280 (9:16)', width: 720, height: 1280, orientation: '9:16' },
  { id: '1080p-16x9', label: '1920x1080 (16:9)', width: 1920, height: 1080, orientation: '16:9' },
  { id: '1080p-9x16', label: '1080x1920 (9:16)', width: 1080, height: 1920, orientation: '9:16' },
  { id: '1440p-16x9', label: '2560x1440 (16:9)', width: 2560, height: 1440, orientation: '16:9' },
  { id: '1440p-9x16', label: '1440x2560 (9:16)', width: 1440, height: 2560, orientation: '9:16' },
  { id: '2160p-16x9', label: '3840x2160 (16:9)', width: 3840, height: 2160, orientation: '16:9' },
  { id: '2160p-9x16', label: '2160x3840 (9:16)', width: 2160, height: 3840, orientation: '9:16' },
];

const FPS_PRESETS = [24, 30, 60];

const BITRATE_PRESETS = [2000, 3000, 4000, 5000, 6000, 8000];

function generateRoomId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().split('-')[0] + '-' + Math.random().toString(36).slice(2, 6);
  }
  return 'sala-' + Math.random().toString(36).slice(2, 10);
}

function readPersistedRoomId() {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return null;
    }
    const stored = window.localStorage.getItem(ROOM_ID_STORAGE_KEY);
    if (typeof stored === 'string' && stored.trim() !== '') {
      return stored.trim();
    }
  } catch (_) {
    // Acceso a localStorage bloqueado o no disponible
  }
  return null;
}

export function parseRouteParams(searchString = window.location.search) {
  const params = new URLSearchParams(typeof searchString === 'string' ? searchString : '');
  const hasView = params.has('view');
  const rawId = params.get('id');
  const rawPassword = params.get('password');

  const roomId = rawId !== null && rawId.trim() !== '' ? rawId.trim() : null;
  const password = rawPassword !== null ? rawPassword : null;

  return {
    mode: hasView ? 'viewer' : 'emitter',
    roomId,
    password,
  };
}

export function resolveRoomId(urlRoomId, generateIfMissing = true) {
  if (typeof urlRoomId === 'string' && urlRoomId.trim() !== '') {
    return urlRoomId.trim();
  }

  const storedRoomId = readPersistedRoomId();
  if (storedRoomId) {
    return storedRoomId;
  }

  if (generateIfMissing) {
    return generateRoomId();
  }

  return '';
}

export function persistRoomId(roomId) {
  const normalized = typeof roomId === 'string' ? roomId.trim() : '';
  try {
    if (typeof window !== 'undefined' && window.localStorage && normalized !== '') {
      window.localStorage.setItem(ROOM_ID_STORAGE_KEY, normalized);
    }
  } catch (_) {
    // Ignorar errores de cuota o privacidad en localStorage
  }
  return normalized;
}

export function buildObsViewerUrl(roomId, password = '', baseHref = window.location.href) {
  const url = new URL(baseHref);
  const searchParams = new URLSearchParams();

  searchParams.set('view', '');
  if (typeof roomId === 'string' && roomId.trim() !== '') {
    searchParams.set('id', roomId.trim());
  }
  if (typeof password === 'string' && password.length > 0) {
    searchParams.set('password', password);
  }

  const queryString = searchParams
    .toString()
    .replace(/(^|&)view=(&|$)/, '$1view$2');

  url.search = queryString ? `?${queryString}` : '?view';
  url.hash = '';
  return url.toString();
}

// URL de la página del control remoto, junto a la app (misma carpeta)
export function buildRemoteControlUrl(roomId, password = '', baseHref = window.location.href) {
  const url = new URL('remotecontrol.html', baseHref);
  const params = new URLSearchParams();
  if (typeof roomId === 'string' && roomId.trim() !== '') params.set('id', roomId.trim());
  if (typeof password === 'string' && password.length > 0) params.set('password', password);
  const qs = params.toString();
  url.search = qs ? `?${qs}` : '';
  url.hash = '';
  return url.toString();
}

export function getPeerConfig(overrides = {}) {
  const opts = overrides && typeof overrides === 'object' ? overrides : {};
  const customIceServers =
    opts.config && Array.isArray(opts.config.iceServers) && opts.config.iceServers.length > 0
      ? opts.config.iceServers
      : DEFAULT_STUN_SERVERS;

  const peerConfig = {
    config: {
      ...(opts.config && typeof opts.config === 'object' ? opts.config : {}),
      iceServers: customIceServers,
    },
  };

  if (typeof opts.host === 'string' && opts.host.trim() !== '') {
    peerConfig.host = opts.host.trim();
  }
  if (typeof opts.port === 'number' && Number.isFinite(opts.port) && opts.port > 0) {
    peerConfig.port = opts.port;
  }
  if (typeof opts.path === 'string' && opts.path.trim() !== '') {
    peerConfig.path = opts.path.trim();
  }
  if (typeof opts.secure === 'boolean') {
    peerConfig.secure = opts.secure;
  }

  return peerConfig;
}

export function getMediaPresets() {
  return {
    resolutions: RESOLUTION_PRESETS.map((preset) => ({ ...preset })),
    fpsList: [...FPS_PRESETS],
    bitrateList: [...BITRATE_PRESETS],
  };
}

export function clampAndStepValue(value, min, max, step = 1) {
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue)) {
    return Number.isFinite(Number(min)) ? Number(min) : 0;
  }

  const hasMin = Number.isFinite(Number(min));
  const hasMax = Number.isFinite(Number(max));
  const minVal = hasMin ? Number(min) : -Infinity;
  const maxVal = hasMax ? Number(max) : Infinity;

  let clamped = Math.min(Math.max(numericValue, minVal), maxVal);

  const numericStep = Number(step);
  if (Number.isFinite(numericStep) && numericStep > 0) {
    const anchor = hasMin ? minVal : 0;
    const stepped = anchor + Math.round((clamped - anchor) / numericStep) * numericStep;
    const stepStr = String(numericStep);
    const decimals = stepStr.includes('.') ? stepStr.split('.')[1].length : 0;
    const rounded = decimals > 0 ? Number(stepped.toFixed(decimals)) : stepped;
    clamped = Math.min(Math.max(rounded, minVal), maxVal);
  }

  return clamped;
}

// ===== Opciones según la cámara =====
// Devuelve solo las resoluciones y FPS que la cámara activa declara poder entregar.
// Si la cámara no informa límites (o el navegador no soporta getCapabilities), no oculta nada.
export function getSupportedMediaPresets(capabilities) {
  const all = getMediaPresets();
  const caps = capabilities && typeof capabilities === 'object' ? capabilities : {};
  const maxOf = (c) =>
    c && typeof c === 'object' && Number.isFinite(c.max) && c.max > 0 ? c.max : null;

  const capW = maxOf(caps.width);
  const capH = maxOf(caps.height);
  const capFps = maxOf(caps.frameRate);

  let resolutions = all.resolutions;
  if (capW && capH) {
    // Se compara lado largo con lado largo y corto con corto, porque la misma cámara
    // puede entregar 1280x720 o 720x1280 según la orientación elegida.
    const longMax = Math.max(capW, capH);
    const shortMax = Math.min(capW, capH);
    resolutions = all.resolutions.filter(
      (p) => Math.max(p.width, p.height) <= longMax && Math.min(p.width, p.height) <= shortMax
    );
    if (resolutions.length === 0) {
      resolutions = all.resolutions.slice(0, 2); // 480p en ambas orientaciones
    }
  }

  let fpsList = all.fpsList;
  if (capFps) {
    fpsList = all.fpsList.filter((f) => f <= capFps + 0.5);
    if (fpsList.length === 0) {
      fpsList = [all.fpsList[0]];
    }
  }

  return {
    resolutions: resolutions.map((r) => ({ ...r })),
    fpsList: [...fpsList],
    bitrateList: [...all.bitrateList],
    hidden: {
      resolutions: all.resolutions.filter((r) => !resolutions.some((s) => s.id === r.id)).map((r) => r.id),
      fps: all.fpsList.filter((f) => !fpsList.includes(f)),
    },
  };
}

// Si la resolución elegida ya no está disponible, busca la más cercana sin pasarse
// y en la misma orientación.
export function pickSupportedResolutionId(currentId, supportedResolutions) {
  const list = Array.isArray(supportedResolutions) ? supportedResolutions : [];
  if (list.length === 0) return currentId;
  if (list.some((r) => r.id === currentId)) return currentId;

  const current = RESOLUTION_PRESETS.find((r) => r.id === currentId);
  if (!current) {
    return (list.find((r) => r.id === '720p-16x9') || list[0]).id;
  }

  const sameOrientation = list.filter((r) => r.orientation === current.orientation);
  const pool = sameOrientation.length > 0 ? sameOrientation : list;
  const pixels = (r) => r.width * r.height;
  const target = pixels(current);

  const below = pool.filter((r) => pixels(r) <= target).sort((a, b) => pixels(b) - pixels(a));
  if (below.length > 0) return below[0].id;
  return pool.slice().sort((a, b) => pixels(a) - pixels(b))[0].id;
}

export function pickSupportedFps(currentFps, supportedFps) {
  const list = Array.isArray(supportedFps) ? supportedFps : [];
  if (list.length === 0) return currentFps;
  if (list.includes(currentFps)) return currentFps;
  const below = list.filter((f) => f <= currentFps).sort((a, b) => b - a);
  return below.length > 0 ? below[0] : Math.min(...list);
}

// ===== Perfiles =====
export const CODEC_OPTIONS = ['auto', 'h264', 'vp8'];

// Un único normalizador para perfiles guardados, importados y recién creados.
// codec, deviceId y deviceLabel quedan en null si el perfil no los tiene (perfiles antiguos),
// para que al aplicarlo NO cambien el códec ni la cámara actuales.
export function normalizeProfile(item, index = 0, fallbackPrefix = 'Perfil guardado') {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;

  const text = (v) => (typeof v === 'string' ? v.trim() : '');
  const positive = (v, fallback) =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback;

  const sensorValues = {};
  if (item.sensorValues && typeof item.sensorValues === 'object') {
    for (const [k, v] of Object.entries(item.sensorValues)) {
      if (k === '__proto__') continue;
      if (typeof v === 'number' && Number.isFinite(v)) sensorValues[k] = v;
    }
  }

  const modeValues = {};
  if (item.modeValues && typeof item.modeValues === 'object') {
    for (const [k, v] of Object.entries(item.modeValues)) {
      if (k === '__proto__') continue;
      if (typeof v === 'string' && v.trim() !== '') modeValues[k] = v;
    }
  }

  return {
    name: text(item.name) || `${fallbackPrefix} ${index + 1}`,
    createdAt: typeof item.createdAt === 'string' ? item.createdAt : new Date().toISOString(),
    resolutionId: RESOLUTION_PRESETS.some((r) => r.id === item.resolutionId)
      ? item.resolutionId
      : '720p-16x9',
    fps: positive(item.fps, 30),
    bitrateKbps: positive(item.bitrateKbps, 4000),
    codec: CODEC_OPTIONS.includes(item.codec) ? item.codec : null,
    deviceId: text(item.deviceId) || null,
    deviceLabel: text(item.deviceLabel) || null,
    sensorValues,
    modeValues,
  };
}

// Toma el estado de los sensores y devuelve lo que vale la pena guardar en un perfil.
// Un valor manual (ISO, tiempo de exposición, temperatura, distancia de enfoque) solo se guarda
// si su modo está en "manual"; en automático Chrome informa 0 y se guardaría basura.
// `groups` es SENSOR_GROUPS de camera.js: { exposureMode: ['exposureTime','iso'], ... }
export function collectProfileSensorState({ capabilities, state, groups, excluded } = {}) {
  const caps = capabilities && typeof capabilities === 'object' ? capabilities : {};
  const st = state && typeof state === 'object' ? state : {};
  const exclude = excluded instanceof Set ? excluded : new Set(Array.isArray(excluded) ? excluded : []);

  const governingMode = {};
  for (const [mode, keys] of Object.entries(groups || {})) {
    keys.forEach((k) => {
      governingMode[k] = mode;
    });
  }

  const sensorValues = {};
  const modeValues = {};

  for (const [key, cap] of Object.entries(caps)) {
    if (exclude.has(key)) continue;

    if (Array.isArray(cap)) {
      const v = st[key];
      if (typeof v === 'string' && cap.includes(v)) modeValues[key] = v; // descarta "none"
      continue;
    }

    if (cap && typeof cap === 'object' && typeof cap.min === 'number' && typeof cap.max === 'number') {
      const v = st[key];
      if (typeof v !== 'number' || !Number.isFinite(v)) continue;
      const mode = governingMode[key];
      if (mode && Array.isArray(caps[mode]) && st[mode] !== 'manual') continue;
      sensorValues[key] = v;
    }
  }

  return { sensorValues, modeValues };
}

// Al aplicar un perfil en otro teléfono o navegador, el deviceId no coincide:
// primero se busca por identificador, luego por nombre, y si no hay nada se mantiene la actual.
export function resolveProfileDevice(profile, devices, currentDeviceId = '') {
  const list = Array.isArray(devices) ? devices : [];
  const keep = { deviceId: currentDeviceId || '', matchedBy: 'ninguna' };
  if (!profile) return keep;

  if (profile.deviceId) {
    const byId = list.find((d) => d && d.deviceId === profile.deviceId);
    if (byId) return { deviceId: byId.deviceId, matchedBy: 'id' };
  }
  if (profile.deviceLabel) {
    const wanted = String(profile.deviceLabel).trim().toLowerCase();
    const byLabel = list.find(
      (d) => d && d.deviceId && String(d.label || '').trim().toLowerCase() === wanted
    );
    if (byLabel) return { deviceId: byLabel.deviceId, matchedBy: 'nombre' };
  }
  return profile.deviceId || profile.deviceLabel ? keep : { ...keep, matchedBy: 'sin-dato' };
}

// ===== Formato de valores del sensor =====
// Los pasos llegan como float32 (0.00999999977...) y producen valores como 0.2199999988.
// Se limpia solo lo que se MUESTRA; lo que se envía al sensor no cambia.
export function decimalsForStep(step) {
  const n = Number(step);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const str = String(Number(n.toPrecision(3)));
  if (str.includes('e')) return 6;
  return str.includes('.') ? str.split('.')[1].length : 0;
}

export function formatSensorValue(value, step) {
  const v = Number(value);
  if (!Number.isFinite(v)) return '';
  return String(Number(v.toFixed(Math.min(decimalsForStep(step), 6))));
}

const SESSION_KEY = 'obs_p2p_session_v1';
let sessionTimer = null;
let pendingPatch = {};

export function loadSession() {
  let stored = {};
  try {
    const o = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
    if (o && typeof o === 'object') stored = o;
  } catch (_) {}
  return { ...stored, ...pendingPatch };   // incluye lo aún no volcado
}

export function saveSession(patch) {
  pendingPatch = { ...pendingPatch, ...patch };
  clearTimeout(sessionTimer);
  sessionTimer = setTimeout(flushSession, 250);
}

export function flushSession() {
  clearTimeout(sessionTimer);
  if (!Object.keys(pendingPatch).length) return;
  const merged = loadSession();
  pendingPatch = {};
  try { localStorage.setItem(SESSION_KEY, JSON.stringify(merged)); } catch (_) {}
}

window.addEventListener('pagehide', flushSession);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushSession();
});