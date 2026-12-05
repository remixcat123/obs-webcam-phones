import {
  parseRouteParams,
  resolveRoomId,
  persistRoomId,
  buildObsViewerUrl,
  getPeerConfig,
  getMediaPresets,
  getSupportedMediaPresets,
  pickSupportedResolutionId,
  pickSupportedFps,
  normalizeProfile,
  collectProfileSensorState,
  resolveProfileDevice,
  formatSensorValue,
  buildRemoteControlUrl,
  clampAndStepValue,
  loadSession,
  saveSession,
} from './config.js';
import {
  listVideoInputs,
  openCameraStream,
  readTrackCapabilitiesAndSettings,
  requestScreenWakeLock,
  stopCameraStream,
  getDesiredState,
  queueSensorPatch,
  reapplyDesiredState,
  restoreSensorState,
  restoreSensorStateVerified,
  SENSOR_GROUPS,
} from './camera.js';
import {
  createEmitterPeer,
  applySenderEncodingParams,
  replaceActiveVideoTrack,
  startViewerAutoHealing,
  collectWebRtcStats,
  describeConnection,
  callLog,
} from './webrtc.js';
import { REMOTE_ERRORS, buildHello, buildState, sanitizeRemotePatch } from './remote.js';
import {
  EXCLUDED_SENSOR_KEYS,
  formatCapabilityLabel,
  renderSensorControls,
} from './sensorui.js';

const STORAGE_KEY_PROFILES = 'obs_p2p_webcam_profiles';

const appState = {
  mode: 'emitter',
  roomId: '',
  roomPassword: '',
  selectedDeviceId: '',
  resolutionId: '720p-16x9',
  fps: 30,
  bitrateKbps: 4000,
  codec: 'auto',
  powerSaver: false,
  restoreLog: [],
  remoteEnabled: false,
  remoteCount: 0,
  capsAtOpen: null,
  capsLog: [],
  capTimers: [],
  codecInfo: null,
  stream: null,
  track: null,
  capabilities: {},
  settings: {},
  emitterPeerController: null,
  activePeerConnections: new Set(),
  viewerController: null,
  wakeLockSentinel: null,
  profiles: [],
  statsTimer: null,
  prevStatsSample: null,
  toastTimer: null,
  listenersBound: false,
};

function getEl(id) {
  return document.getElementById(id);
}

function saveProfilesToLocalStorage() {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(STORAGE_KEY_PROFILES, JSON.stringify(appState.profiles));
  } catch (_) {}
}

function loadProfilesFromLocalStorage() {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(STORAGE_KEY_PROFILES);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item, idx) => normalizeProfile(item, idx, 'Perfil guardado'))
      .filter(Boolean);
  } catch (_) {
    return [];
  }
}

function setStatus(statusKey, labelText) {
  const indicator = getEl('status-indicator');
  const statusText = getEl('status-text');

  if (indicator) {
    indicator.classList.remove(
      'status-dot--init',
      'status-dot--ready',
      'status-dot--streaming',
      'status-dot--error'
    );
    const validModifiers = ['init', 'ready', 'streaming', 'error'];
    const mod = validModifiers.includes(statusKey) ? statusKey : 'init';
    indicator.classList.add(`status-dot--${mod}`);
  }

  if (statusText && typeof labelText === 'string') {
    statusText.textContent = labelText;
  }
}

function updateWakeLockBadge(active) {
  const badge = getEl('wakelock-badge');
  if (!badge) return;
  if (active) {
    badge.textContent = 'WakeLock: Activo';
  } else if (typeof navigator !== 'undefined' && navigator.wakeLock) {
    badge.textContent = 'WakeLock: Inactivo';
  } else {
    badge.textContent = 'WakeLock: No soportado';
  }
}

// Modo ahorro: desconecta el video local (deja de reproducirlo y pintarlo) y deja el
// monitor de métricas parado. La captura y la transmisión siguen funcionando igual.
function applyPowerSaver() {
  const on = Boolean(appState.powerSaver);

  const container = getEl('preview-container');
  if (container) container.classList.toggle('preview-container--saver', on);

  const note = getEl('preview-off-note');
  if (note) note.classList.toggle('hidden', !on);

  const video = getEl('local-video');
  if (video) {
    if (on) {
      try { video.pause(); } catch (_) {}
      video.srcObject = null;
    } else if (appState.stream) {
      video.srcObject = appState.stream;
      const p = video.play();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    }
  }

  const details = getEl('stats-details');
  if (details) {
    details.classList.toggle('stats-off', on);
    if (on) {
      details.open = false;
      stopStatsMonitor();
    }
  }
}

function updatePreviewFormatBadge() {
  const badge = getEl('preview-format-badge');
  const container = getEl('preview-container');
  const presets = getMediaPresets();
  const preset =
    presets.resolutions.find((r) => r.id === appState.resolutionId) || presets.resolutions[0];

  const actualWidth =
    appState.settings && typeof appState.settings.width === 'number' && appState.settings.width > 0
      ? appState.settings.width
      : preset
      ? preset.width
      : 1280;
  const actualHeight =
    appState.settings && typeof appState.settings.height === 'number' && appState.settings.height > 0
      ? appState.settings.height
      : preset
      ? preset.height
      : 720;
  const actualFps =
    appState.settings &&
    typeof appState.settings.frameRate === 'number' &&
    appState.settings.frameRate > 0
      ? Math.round(appState.settings.frameRate)
      : appState.fps;

  if (badge) {
    badge.textContent = `${actualWidth}x${actualHeight} · ${actualFps} FPS`;
  }

  if (container) {
    const orientation =
      actualHeight > actualWidth ? '9:16' : preset ? preset.orientation : '16:9';
    container.dataset.orientation = orientation;
    container.classList.toggle('preview-container--portrait', orientation === '9:16');
    container.classList.toggle('preview-container--landscape', orientation !== '9:16');
  }
}

function populateFormatSelectors(presetsOverride) {
  const presets = presetsOverride || getSupportedMediaPresets(appState.capabilities);
  const resSelect = getEl('resolution-select');
  const fpsSelect = getEl('fps-select');
  const bitrateSelect = getEl('bitrate-select');

  if (resSelect) {
    resSelect.innerHTML = '';
    presets.resolutions.forEach((item) => {
      const opt = document.createElement('option');
      opt.value = item.id;
      opt.textContent = item.label;
      if (item.id === appState.resolutionId) {
        opt.selected = true;
      }
      resSelect.appendChild(opt);
    });
  }

  if (fpsSelect) {
    fpsSelect.innerHTML = '';
    presets.fpsList.forEach((fpsVal) => {
      const opt = document.createElement('option');
      opt.value = String(fpsVal);
      opt.textContent = `${fpsVal} fps`;
      if (fpsVal === appState.fps) {
        opt.selected = true;
      }
      fpsSelect.appendChild(opt);
    });
  }

  if (bitrateSelect) {
    bitrateSelect.innerHTML = '';
    presets.bitrateList.forEach((kbps) => {
      const opt = document.createElement('option');
      opt.value = String(kbps);
      opt.textContent = `${kbps} kbps`;
      if (kbps === appState.bitrateKbps) {
        opt.selected = true;
      }
      bitrateSelect.appendChild(opt);
    });
  }
}

// Vuelve a llenar los selectores con lo que la cámara activa soporta y corrige la
// elección guardada si ya no es válida (por ejemplo 60 fps en una cámara de 30).
function refreshFormatOptionsForCamera() {
  const supported = getSupportedMediaPresets(appState.capabilities);
  const nextResolutionId = pickSupportedResolutionId(appState.resolutionId, supported.resolutions);
  const nextFps = pickSupportedFps(appState.fps, supported.fpsList);

  const notes = [];
  if (nextResolutionId !== appState.resolutionId) {
    const found = supported.resolutions.find((r) => r.id === nextResolutionId);
    notes.push(`resolución ${found ? found.label : nextResolutionId}`);
    appState.resolutionId = nextResolutionId;
  }
  if (nextFps !== appState.fps) {
    notes.push(`${nextFps} fps`);
    appState.fps = nextFps;
  }
  if (notes.length > 0) {
    saveSession({ resolutionId: appState.resolutionId, fps: appState.fps });
  }

  populateFormatSelectors(supported);

  if (notes.length > 0) {
    showToast(`Esta cámara no admite lo guardado. Ajustado a: ${notes.join(' y ')}.`, 4200);
  }
  return { supported, notes };
}

function currentCameraLabel() {
  if (appState.track && typeof appState.track.label === 'string' && appState.track.label.trim() !== '') {
    return appState.track.label.trim();
  }
  const sel = getEl('camera-select');
  const opt = sel && sel.selectedOptions && sel.selectedOptions[0];
  return opt && typeof opt.textContent === 'string' ? opt.textContent.trim() : '';
}

function findPreferredBackCameraDeviceId(devices) {
  const back = devices.filter(
    (d) => d.deviceId && /back|rear|environment|trasera|posterior/i.test(d.label || '')
  );
  if (!back.length) return '';
  const idx = (d) => {
    const m = /camera2?\s*(\d+)/i.exec(d.label || '');
    return m ? +m[1] : 999;
  };
  return back.sort((a, b) => idx(a) - idx(b))[0].deviceId;
}

async function refreshCameraDeviceList(preferredDeviceId = '') {
  const cameraSelect = getEl('camera-select');
  const devices = await listVideoInputs();

  const activeTrackDeviceId =
    appState.settings && typeof appState.settings.deviceId === 'string'
      ? appState.settings.deviceId
      : '';
  const targetId = preferredDeviceId || activeTrackDeviceId || appState.selectedDeviceId;

  if (cameraSelect) {
    cameraSelect.innerHTML = '';
    if (devices.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'Cámara predeterminada';
      cameraSelect.appendChild(opt);
    } else {
      devices.forEach((dev) => {
        const opt = document.createElement('option');
        opt.value = dev.deviceId;
        opt.textContent = dev.label;
        if (dev.deviceId === targetId) {
          opt.selected = true;
        }
        cameraSelect.appendChild(opt);
      });
    }
  }

  if (targetId) {
    appState.selectedDeviceId = targetId;
  } else if (devices[0] && devices[0].deviceId) {
    appState.selectedDeviceId = devices[0].deviceId;
  }

  return devices;
}

function getSelectedResolutionPreset() {
  const presets = getMediaPresets();
  return (
    presets.resolutions.find((r) => r.id === appState.resolutionId) || presets.resolutions[0]
  );
}

// La interfaz muestra lo que se pidió y se aceptó (desired), y cae a lo que informa la cámara
function sensorViewState() {
  return { ...appState.settings, ...(appState.track ? getDesiredState(appState.track) : {}) };
}

async function commitSensorChange(patch, options = {}) {
  const { notify = true } = options;
  if (!appState.track) return null;
    if (patch.exposureTime !== undefined && appState.fps > 0) {
    const frameUnits = 10000 / appState.fps;   // duración de un cuadro en unidades de 100 µs
    if (patch.exposureTime > frameUnits * 0.7) {
      showToast('Exposición larga: puede bajar los FPS (prueba 1/60 s o más corto).');
    }
  }
  const result = await queueSensorPatch(appState.track, patch, 100);
  if (!result) return null;
  if (result.settings) appState.settings = result.settings;
  persistSensors();
  const rejectedKeys = Object.keys(result.rejected || {});
  if (rejectedKeys.length) {
    showToast(`El sensor rechazó: ${rejectedKeys.map(formatCapabilityLabel).join(', ')}`);
  }
  renderActiveSensorControls();
  updatePreviewFormatBadge();
  if (notify) notifyRemote('state', { rejected: rejectedKeys });
  return result;
}

function renderActiveSensorControls() {
  renderSensorControls(
    appState.capabilities,
    sensorViewState(),
    (key, value) => commitSensorChange({ [key]: value }),
    (modeKey, value) => commitSensorChange({ [modeKey]: value }),
    appState.settings
  );
}

function listCodecs(kind) {
  try {
    const Ctor = kind === 'sender'
      ? (typeof RTCRtpSender !== 'undefined' ? RTCRtpSender : null)
      : (typeof RTCRtpReceiver !== 'undefined' ? RTCRtpReceiver : null);
    if (!Ctor || !Ctor.getCapabilities) return null;
    return Ctor.getCapabilities('video').codecs
      .filter((c) => !/rtx|red|ulpfec|flexfec/i.test(c.mimeType))
      .map((c) => c.mimeType + (c.sdpFmtpLine ? ' [' + c.sdpFmtpLine + ']' : ''));
  } catch (_) {
    return null;
  }
}

async function showDiagnostics() {
  const t = appState.track;
  const dump = {
    userAgent: navigator.userAgent,
    label: t && t.label,
    capabilities: t && t.getCapabilities ? t.getCapabilities() : null,
    settings: t && t.getSettings ? t.getSettings() : null,
    desired: t ? getDesiredState(t) : null,
    saved: loadSession().sensors || {},
    capsAtOpen: appState.capsAtOpen,
    capsLog: appState.capsLog,
    restoreLog: appState.restoreLog,
    codecInfo: appState.codecInfo,
    senderCodecs: listCodecs('sender'),
    receiverCodecs: listCodecs('receiver'),
  };
  const connections = [];
  let closedCount = 0;
  for (const pc of appState.activePeerConnections) {
    if (pc.connectionState === 'closed') { closedCount += 1; continue; }
    try {
      const m = await collectWebRtcStats(pc, null);
      connections.push({
        ...describeConnection(pc),
        statsCodec: m.codecLabel,
        limit: m.limitReason,
        resolution: m.resolution,
        fps: m.fps,
      });
    } catch (_) {}
  }
  dump.connections = connections;
  dump.closedConnections = closedCount;
  dump.knownByPeerJS = (() => {
    try {
      const ctrl = appState.emitterPeerController;
      const all = (ctrl && ctrl.peer && ctrl.peer.connections) || {};
      return Object.values(all).reduce((n, list) => n + list.length, 0);
    } catch (_) { return null; }
  })();
  dump.callLog = callLog.slice();
  let ta = getEl('diag-output');
  if (!ta) {
    ta = document.createElement('textarea');
    ta.id = 'diag-output';
    ta.readOnly = true;
    ta.rows = 12;
    ta.style.width = '100%';
    getEl('sensor-controls-container').after(ta);
  }
  ta.value = JSON.stringify(dump, null, 2);
  ta.select();
}

function refreshProfileSelectOptions(selectedName = '') {
  const select = getEl('profile-select');
  if (!select) return;

  select.innerHTML = '';
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent =
    appState.profiles.length > 0
      ? 'Seleccionar perfil...'
      : 'No hay perfiles en sesión';
  select.appendChild(placeholder);

  appState.profiles.forEach((profile, index) => {
    const opt = document.createElement('option');
    opt.value = String(index);
    const resShort = String(profile.resolutionId || '').split('-')[0];
    const codecShort = profile.codec
      ? ` · ${profile.codec === 'h264' ? 'H.264' : profile.codec === 'vp8' ? 'VP8' : 'Auto'}`
      : '';
    opt.textContent = `${profile.name || `Perfil ${index + 1}`} (${resShort} · ${profile.fps} fps${codecShort})`;
    if (selectedName && profile.name === selectedName) {
      opt.selected = true;
    }
    select.appendChild(opt);
  });
}

async function propagateTrackToActivePeers(newTrack) {
  if (!newTrack) return false;
  newTrack.enabled = true;

  const tasks = [];
  for (const pc of appState.activePeerConnections) {
    tasks.push(replaceActiveVideoTrack(pc, newTrack));
  }
  const results = await Promise.allSettled(tasks);
  return results.some((r) => r.status === 'fulfilled' && r.value === true);
}

function persistSensors() {
  const id = appState.settings.deviceId || appState.selectedDeviceId;
  if (!id || !appState.track) return;
  const all = loadSession().sensors || {};
  saveSession({ sensors: { ...all, [id]: getDesiredState(appState.track) } });
}

function changedCapabilityKeys(a, b) {
  const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
  return [...keys].filter((k) => JSON.stringify((a || {})[k]) !== JSON.stringify((b || {})[k]));
}

// Chrome puede completar o cambiar las capacidades poco después de abrir la cámara.
// Se vuelven a leer y, si cambian, se redibujan los controles con el rango nuevo.
function scheduleCapabilityRefresh(track) {
  (appState.capTimers || []).forEach((id) => clearTimeout(id));
  appState.capTimers = [700, 2200].map((ms) =>
    setTimeout(() => {
      if (appState.track !== track || track.readyState === 'ended') return;
      const fresh = readTrackCapabilitiesAndSettings(track).capabilities || {};
      if (Object.keys(fresh).length === 0) return;
      if (JSON.stringify(fresh) === JSON.stringify(appState.capabilities)) return;
      appState.capsLog.push({
        t: new Date().toISOString().slice(11, 19),
        tras_ms: ms,
        cambiaron: changedCapabilityKeys(appState.capabilities, fresh),
      });
      if (appState.capsLog.length > 10) appState.capsLog.shift();
      appState.capabilities = fresh;
      renderActiveSensorControls();
      notifyRemote('hello');
    }, ms)
  );
}

function handleRestoreSettled(track, settings, info) {
  if (appState.track !== track) return;
  if (settings) appState.settings = settings;
  renderActiveSensorControls();
  updatePreviewFormatBadge();
  notifyRemote('state');
  if (info && info.final && info.missing && info.missing.length > 0) {
    showToast(
      `No se pudo restaurar: ${info.missing.map(formatCapabilityLabel).join(', ')}. Vuelve a aplicarlo a mano.`,
      5000
    );
  }
}

async function initializeOrSwitchCamera(options = {}) {
  const { resetFresh = true, preferredDeviceId = '', allowRearFallback = false } = options || {};
  const preset = getSelectedResolutionPreset();
  const isExplicitLensSwitch =
    typeof preferredDeviceId === 'string' && preferredDeviceId.trim() !== '';
  const targetDeviceId = isExplicitLensSwitch
    ? preferredDeviceId.trim()
    : appState.selectedDeviceId || undefined;

  const previousStream = appState.stream;
  const previousDeviceId = appState.selectedDeviceId;

  try {
    setStatus('init', 'Iniciando...');

    if (isExplicitLensSwitch && previousStream) {
      stopCameraStream(previousStream);
      appState.stream = null;
      appState.track = null;
    }

    const opened = await openCameraStream({
      deviceId: targetDeviceId,
      width: preset ? preset.width : undefined,
      height: preset ? preset.height : undefined,
      fps: appState.fps,
    });

    appState.stream = opened.stream;
    appState.track = opened.track;
    if (appState.track) {
      appState.track.enabled = true;
      try { appState.track.contentHint = 'motion'; } catch (_) {}
    }
    appState.capabilities = opened.capabilities || {};
    appState.settings = opened.settings || {};
    appState.capsAtOpen = JSON.parse(JSON.stringify(appState.capabilities));
    scheduleCapabilityRefresh(appState.track);
    refreshFormatOptionsForCamera();

    const devId = appState.settings.deviceId || '';
    const saved = (loadSession().sensors || {})[devId] || {};
    const restoredTrack = appState.track;
    appState.restoreLog = [];
    const restored = await restoreSensorStateVerified(restoredTrack, saved, {
      isCurrent: () => appState.track === restoredTrack,
      onEvent: (ev) => {
        appState.restoreLog.push({ t: new Date().toISOString().slice(11, 19), ...ev });
        if (appState.restoreLog.length > 20) appState.restoreLog.shift();
      },
      onSettled: (settings, info) => handleRestoreSettled(restoredTrack, settings, info),
    });
    if (restored && restored.settings) appState.settings = restored.settings;
    const cont = getEl('sensor-controls-container');
    if (cont) cont.innerHTML = '';

    if (typeof appState.settings.deviceId === 'string' && appState.settings.deviceId) {
      appState.selectedDeviceId = appState.settings.deviceId;
    } else if (isExplicitLensSwitch) {
      appState.selectedDeviceId = targetDeviceId;
    }

    const localVideo = getEl('local-video');
    if (localVideo && !appState.powerSaver) {
      localVideo.srcObject = appState.stream;
      try {
        await localVideo.play();
      } catch (_) {}
    }

    const devices = await refreshCameraDeviceList(appState.selectedDeviceId);

    if (allowRearFallback && !isExplicitLensSwitch && !targetDeviceId) {
      const rearId = findPreferredBackCameraDeviceId(devices);
      if (rearId && rearId !== appState.selectedDeviceId) {
        await initializeOrSwitchCamera({
          resetFresh,
          preferredDeviceId: rearId,
          allowRearFallback: false,
        });
        return;
      }
    }

    if (appState.selectedDeviceId) {
      saveSession({ deviceId: appState.selectedDeviceId });
    }

    updatePreviewFormatBadge();
    renderActiveSensorControls();

    if (appState.track && previousStream && previousStream !== appState.stream) {
      const replaced = await propagateTrackToActivePeers(appState.track);
      if (isExplicitLensSwitch && replaced) {
        showToast('Cámara actualizada en la transmisión.');
      }
      stopCameraStream(previousStream);
    }

    if (resetFresh) {
      appState.wakeLockSentinel = await requestScreenWakeLock(appState.wakeLockSentinel);
      updateWakeLockBadge(
        Boolean(appState.wakeLockSentinel && !appState.wakeLockSentinel.released)
      );
    }

    const hasStreamingPeer = appState.activePeerConnections.size > 0;
    setStatus(
      hasStreamingPeer ? 'streaming' : 'ready',
      hasStreamingPeer ? 'Transmitiendo a OBS' : 'Listo para OBS'
    );
    notifyRemote('hello');
  } catch (err) {
    if (previousStream && previousStream !== appState.stream) {
      stopCameraStream(previousStream);
    }

    if (!isExplicitLensSwitch) {
      appState.selectedDeviceId = previousDeviceId;
    }

    setStatus('error', 'Error de cámara');
    showToast(
      `Error de cámara: ${err && err.message ? err.message : 'No se pudo acceder al sensor'}`
    );
  }
}

function registerPeerConnection(pc) {
  for (const old of [...appState.activePeerConnections]) {
    if (old.connectionState === 'closed') appState.activePeerConnections.delete(old);
  }
  if (!pc || appState.activePeerConnections.has(pc)) return;
  appState.activePeerConnections.add(pc);
  applySenderEncodingParams(pc, appState.bitrateKbps);

  const cleanupPc = () => {
    appState.activePeerConnections.delete(pc);
  };

  pc.addEventListener('connectionstatechange', () => {
    if (
      pc.connectionState === 'failed' ||
      pc.connectionState === 'disconnected' ||
      pc.connectionState === 'closed'
    ) {
      cleanupPc();
    }
  });
  pc.addEventListener('iceconnectionstatechange', () => {
    if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'closed') {
      cleanupPc();
    }
  });
}

// ===== Control remoto =====
async function applyBitrate(kbps) {
  if (!Number.isFinite(kbps) || kbps <= 0) return false;
  appState.bitrateKbps = kbps;
  saveSession({ bitrateKbps: kbps });
  const sel = getEl('bitrate-select');
  if (sel) sel.value = String(kbps);
  const ctrl = appState.emitterPeerController;
  if (ctrl && typeof ctrl.setMaxBitrate === 'function') await ctrl.setMaxBitrate(kbps);
  showToast(`Bitrate máx. configurado: ${kbps} kbps`);
  return true;
}

function buildRemoteHello() {
  const w = appState.settings && appState.settings.width;
  const h = appState.settings && appState.settings.height;
  return buildHello({
    capabilities: appState.capabilities,
    view: sensorViewState(),
    live: appState.settings,
    cameraLabel: currentCameraLabel(),
    resolution: w && h ? `${w}x${h}` : '',
    bitrateKbps: appState.bitrateKbps,
    bitrateList: getMediaPresets().bitrateList,
  });
}

function remoteApi() {
  const ctrl = appState.emitterPeerController;
  return ctrl && ctrl.remote ? ctrl.remote : null;
}

// Reenvía el estado a los controles conectados; sin controles no hace nada
function notifyRemote(kind = 'state', extra = {}) {
  const remote = remoteApi();
  if (!remote || remote.count() === 0) return;
  if (kind === 'hello') {
    remote.broadcast(buildRemoteHello());
  } else {
    remote.broadcast(
      buildState({
        capabilities: appState.capabilities,
        view: sensorViewState(),
        live: appState.settings,
        bitrateKbps: appState.bitrateKbps,
        rejected: extra.rejected,
      })
    );
  }
}

function updateRemoteStatus() {
  const el = getEl('remote-status');
  if (!el) return;
  if (!appState.remoteEnabled) el.textContent = 'Apagado';
  else if (appState.remoteCount === 0) el.textContent = 'Activo, esperando un control';
  else if (appState.remoteCount === 1) el.textContent = '1 control conectado';
  else el.textContent = `${appState.remoteCount} controles conectados`;
}

function disableRemote(code, message) {
  appState.remoteEnabled = false;
  saveSession({ remoteEnabled: false });
  const toggle = getEl('remote-toggle');
  if (toggle) toggle.checked = false;
  const remote = remoteApi();
  if (remote) remote.closeAll(code, message);
  appState.remoteCount = 0;
  updateRemoteStatus();
}

async function handleRemoteMessage(msg, reply) {
  switch (msg.t) {
    case 'ping':
      reply({ t: 'pong', n: typeof msg.n === 'number' ? msg.n : 0 });
      break;
    case 'sync':
      reply(buildRemoteHello());
      break;
    case 'bitrate': {
      const kbps = Number(msg.kbps);
      const allowed = getMediaPresets().bitrateList.includes(kbps);
      if (allowed) await applyBitrate(kbps);
      notifyRemote('state', { rejected: allowed ? [] : ['bitrate'] });
      break;
    }
    case 'set': {
      const { patch, dropped } = sanitizeRemotePatch(msg.patch, appState.capabilities);
      let rejected = [...dropped];
      if (Object.keys(patch).length > 0) {
        const result = await commitSensorChange(patch, { notify: false });
        rejected = rejected.concat(Object.keys((result && result.rejected) || {}));
      }
      notifyRemote('state', { rejected });
      break;
    }
    default:
      break;
  }
}

function setupEmitterPeer() {
  if (appState.emitterPeerController) {
    appState.emitterPeerController.destroy();
    appState.emitterPeerController = null;
  }
  appState.activePeerConnections.clear();
  appState.remoteCount = 0;
  updateRemoteStatus();

  setStatus('init', 'Iniciando...');

  try {
    appState.emitterPeerController = createEmitterPeer({
      roomId: appState.roomId,
      getPassword: () => appState.roomPassword,
      getStream: () => appState.stream,
      getCodec: () => appState.codec,
      getRemoteAccess: () => ({ enabled: appState.remoteEnabled, password: appState.roomPassword }),
      onRemoteOpen: (reply) => reply(buildRemoteHello()),
      onRemoteMessage: (msg, reply) => handleRemoteMessage(msg, reply),
      onRemoteChange: (count) => {
        const grew = count > appState.remoteCount;
        appState.remoteCount = count;
        updateRemoteStatus();
        if (grew) showToast('Control remoto conectado.');
      },
      onCodecResult: (info) => {
        appState.codecInfo = info;
        if (info.requested !== 'auto' && !info.applied) {
          showToast(`No se pudo aplicar ${info.requested}: ${info.reason}`);
        }
      },
      bitrateKbps: appState.bitrateKbps,
      peerConfig: getPeerConfig(),
      onIncomingCall: (call) => {
        if (call && call.peerConnection) {
          registerPeerConnection(call.peerConnection);
        }
      },
      onStatusChange: (status) => {
        if (status === 'streaming') {
          setStatus('streaming', 'Transmitiendo a OBS');
        } else if (status === 'ready') {
          setStatus('ready', 'Listo para OBS');
        } else if (status === 'error') {
          setStatus('error', 'Error de cámara');
        } else {
          setStatus('init', 'Iniciando...');
        }
      },
      onError: (err) => {
        if (err && err.code === 'INVALID_PASSWORD') {
          showToast('Rechazada conexión de receptor: contraseña inválida.');
          return;
        }
        if (err && err.type === 'unavailable-id') {
          showToast('El ID de sala ya está en uso. Cambia o reinicia la sala.');
          setStatus('error', 'Error de cámara');
        }
      },
    });
  } catch (err) {
    setStatus('error', 'Error de cámara');
    showToast(`Error de señalización: ${err && err.message ? err.message : 'PeerJS no disponible'}`);
  }
}

function stopStatsMonitor() {
  if (appState.statsTimer !== null) {
    clearInterval(appState.statsTimer);
    appState.statsTimer = null;
  }
  appState.prevStatsSample = null;
}

function startStatsMonitor() {
  stopStatsMonitor();

  const updateOnce = async () => {
    const details = getEl('stats-details');
    if (!details || !details.open) {
      stopStatsMonitor();
      return;
    }

    const livePcs = Array.from(appState.activePeerConnections).filter(
      (pc) => pc && pc.connectionState !== 'closed' && pc.connectionState !== 'failed'
    );
    const activePc = livePcs[livePcs.length - 1];   // la más reciente
    if (!activePc) {
      const resEl = getEl('stat-resolution');
      const fpsEl = getEl('stat-fps');
      const brEl = getEl('stat-bitrate');
      const rttEl = getEl('stat-rtt');
      const codecElIdle = getEl('stat-codec');
      if (resEl) resEl.textContent = '--';
      if (fpsEl) fpsEl.textContent = '--';
      if (brEl) brEl.textContent = '--';
      if (rttEl) rttEl.textContent = '--';
      if (codecElIdle) codecElIdle.textContent = '--';
      return;
    }

    const metrics = await collectWebRtcStats(activePc, appState.prevStatsSample);
    appState.prevStatsSample = metrics.sample;

    const resEl = getEl('stat-resolution');
    const fpsEl = getEl('stat-fps');
    const brEl = getEl('stat-bitrate');
    const rttEl = getEl('stat-rtt');

    if (resEl) resEl.textContent = metrics.resolution || '--';
    if (fpsEl) {
      const lim = metrics.limitReason && metrics.limitReason !== 'none' ? ` (${metrics.limitReason})` : '';
      fpsEl.textContent = metrics.fps > 0 ? `${metrics.fps} fps${lim}` : '--';
    }
    if (brEl) brEl.textContent = `${metrics.bitrateKbps} kbps`;
    if (rttEl) {
      rttEl.textContent =
        typeof metrics.rttMs === 'number' && Number.isFinite(metrics.rttMs)
          ? `${metrics.rttMs} ms`
          : '--';
    }
    const codecEl = getEl('stat-codec');
    if (codecEl) {
      const extra = livePcs.length > 1 ? ` · ${livePcs.length} conexiones` : '';
      codecEl.textContent = (metrics.codecLabel || '--') + extra;
    }
  };

  updateOnce();
  appState.statsTimer = setInterval(updateOnce, 1000);
}

function showAuthModal(errorMessage = '') {
  const modal = getEl('obs-auth-modal');
  const errEl = getEl('obs-auth-error');
  if (modal) {
    modal.classList.remove('hidden');
    modal.classList.add('modal-backdrop--open');
  }
  if (errEl) {
    if (errorMessage) {
      errEl.textContent = errorMessage;
      errEl.classList.remove('hidden');
    } else {
      errEl.textContent = '';
      errEl.classList.add('hidden');
    }
  }
}

function hideAuthModal() {
  const modal = getEl('obs-auth-modal');
  const errEl = getEl('obs-auth-error');
  if (modal) {
    modal.classList.remove('modal-backdrop--open');
    modal.classList.add('hidden');
  }
  if (errEl) {
    errEl.textContent = '';
    errEl.classList.add('hidden');
  }
}

function bindEmitterEvents() {
  if (appState.listenersBound) return;
  appState.listenersBound = true;

  const roomIdInput = getEl('room-id-input');
  if (roomIdInput) {
    roomIdInput.addEventListener('change', () => {
      const nextId = roomIdInput.value.trim();
      if (!nextId) {
        roomIdInput.value = appState.roomId;
        return;
      }
      if (nextId !== appState.roomId) {
        appState.roomId = persistRoomId(nextId);
        setupEmitterPeer();
        showToast(`Sala actualizada: ${appState.roomId}`);
      }
    });
  }

  const roomPasswordInput = getEl('room-password-input');
  if (roomPasswordInput) {
    roomPasswordInput.addEventListener('input', () => {
      const previous = appState.roomPassword;
      appState.roomPassword = roomPasswordInput.value;
      saveSession({ password: appState.roomPassword });
      if (appState.remoteEnabled && appState.roomPassword.length === 0) {
        disableRemote('NEEDS_PASSWORD', REMOTE_ERRORS.NEEDS_PASSWORD);
        showToast('Control remoto desactivado: exige una clave.', 4500);
      } else if (appState.remoteCount > 0 && appState.roomPassword !== previous) {
        const remote = remoteApi();
        if (remote) remote.closeAll('BAD_PASSWORD', 'La clave cambió: vuelve a conectar.');
        appState.remoteCount = 0;
        updateRemoteStatus();
      }
    });
  }

  const bitrateSelect = getEl('bitrate-select');
  if (bitrateSelect) {
    bitrateSelect.addEventListener('change', async () => {
      if (await applyBitrate(Number(bitrateSelect.value))) notifyRemote('state');
    });
  }

  const remoteToggle = getEl('remote-toggle');
  if (remoteToggle) {
    remoteToggle.addEventListener('change', () => {
      if (remoteToggle.checked && appState.roomPassword.length === 0) {
        remoteToggle.checked = false;
        showToast('El control remoto exige una clave. Escríbela en «Clave Opcional».', 4500);
        return;
      }
      if (remoteToggle.checked) {
        appState.remoteEnabled = true;
        saveSession({ remoteEnabled: true });
        updateRemoteStatus();
        showToast('Control remoto activado.');
      } else {
        disableRemote('DISABLED', REMOTE_ERRORS.DISABLED);
        showToast('Control remoto desactivado.');
      }
    });
  }

  const copyRemoteBtn = getEl('copy-remote-url-btn');
  if (copyRemoteBtn) {
    copyRemoteBtn.addEventListener('click', async () => {
      if (!appState.roomPassword) {
        showToast('Define una clave: el control remoto la exige.', 4500);
        return;
      }
      const remoteUrl = buildRemoteControlUrl(appState.roomId, appState.roomPassword);
      let copied = false;
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(remoteUrl);
          copied = true;
        }
      } catch (_) {
        copied = false;
      }
      const box = getEl('obs-url-fallback-box');
      const input = getEl('obs-url-fallback-input');
      if (copied) {
        if (box) box.classList.add('hidden');
        showToast(
          appState.remoteEnabled
            ? 'URL del control remoto copiada.'
            : 'URL copiada. Recuerda activar «Permitir control remoto».',
          4000
        );
      } else {
        if (input) {
          input.value = remoteUrl;
          input.focus();
          input.select();
        }
        if (box) box.classList.remove('hidden');
        showToast('Portapapeles bloqueado: copia la URL desde el cuadro de respaldo.');
      }
    });
  }

  const saverToggle = getEl('saver-toggle');
  if (saverToggle) {
    saverToggle.addEventListener('change', () => {
      appState.powerSaver = saverToggle.checked;
      saveSession({ powerSaver: appState.powerSaver });
      applyPowerSaver();
      showToast(
        appState.powerSaver
          ? 'Modo ahorro activado: sin preview ni monitor.'
          : 'Modo ahorro desactivado.'
      );
    });
  }

  const codecSelect = getEl('codec-select');
  if (codecSelect) {
    codecSelect.addEventListener('change', () => {
      appState.codec = codecSelect.value;
      saveSession({ codec: appState.codec });
      const ctrl = appState.emitterPeerController;
      if (ctrl && typeof ctrl.closeCalls === 'function') ctrl.closeCalls();
      showToast(
        `Códec: ${codecSelect.options[codecSelect.selectedIndex].text}. Reconectando receptor...`
      );
    });
  }

  const copyBtn = getEl('copy-obs-url-btn');
  const fallbackBox = getEl('obs-url-fallback-box');
  const fallbackInput = getEl('obs-url-fallback-input');
  if (copyBtn) {
    copyBtn.addEventListener('click', async () => {
      const obsUrl = buildObsViewerUrl(appState.roomId, appState.roomPassword);
      let copied = false;
      try {
        if (
          typeof navigator !== 'undefined' &&
          navigator.clipboard &&
          typeof navigator.clipboard.writeText === 'function'
        ) {
          await navigator.clipboard.writeText(obsUrl);
          copied = true;
        }
      } catch (_) {
        copied = false;
      }

      if (copied) {
        if (fallbackBox) fallbackBox.classList.add('hidden');
        showToast('URL para OBS copiada al portapapeles.');
      } else {
        if (fallbackInput) {
          fallbackInput.value = obsUrl;
          fallbackInput.focus();
          fallbackInput.select();
        }
        if (fallbackBox) fallbackBox.classList.remove('hidden');
        showToast('Portapapeles bloqueado: copia la URL desde el cuadro de respaldo.');
      }
    });
  }

  const resetRoomBtn = getEl('reset-room-btn');
  if (resetRoomBtn) {
    resetRoomBtn.addEventListener('click', () => {
      const generated = resolveRoomId(null, true);
      appState.roomId = persistRoomId(generated);
      if (roomIdInput) {
        roomIdInput.value = appState.roomId;
      }
      setupEmitterPeer();
      showToast(`Nueva sala generada: ${appState.roomId}`);
    });
  }

  const oledBtn = getEl('oled-mode-btn');
  if (oledBtn) {
    oledBtn.addEventListener('click', () => {
      setOledSaverActive(true);
    });
  }

  const oledSaver = getEl('oled-saver');
  if (oledSaver) {
    oledSaver.addEventListener('dblclick', () => {
      setOledSaverActive(false);
    });
  }

  const statsDetails = getEl('stats-details');
  if (statsDetails) {
    const statsSummary = statsDetails.querySelector('summary');
    if (statsSummary) {
      statsSummary.addEventListener('click', (e) => {
        if (appState.powerSaver) {
          e.preventDefault();
          showToast('Monitor apagado por el modo ahorro. Desactívalo para verlo.');
        }
      });
    }
    statsDetails.addEventListener('toggle', () => {
      if (statsDetails.open && appState.powerSaver) {
        statsDetails.open = false;
        return;
      }
      if (statsDetails.open) {
        startStatsMonitor();
      } else {
        stopStatsMonitor();
      }
    });
  }

  const cameraSelect = getEl('camera-select');
  if (cameraSelect) {
    cameraSelect.addEventListener('change', async () => {
      const requestedDeviceId = cameraSelect.value;
      await initializeOrSwitchCamera({
        resetFresh: true,
        preferredDeviceId: requestedDeviceId,
        allowRearFallback: false,
      });
    });
  }

  const resolutionSelect = getEl('resolution-select');
  if (resolutionSelect) {
    resolutionSelect.addEventListener('change', async () => {
      appState.resolutionId = resolutionSelect.value;
      saveSession({ resolutionId: appState.resolutionId });
      updatePreviewFormatBadge();
      await initializeOrSwitchCamera({
        resetFresh: false,
        preferredDeviceId: appState.selectedDeviceId,
        allowRearFallback: false,
      });
    });
  }

  const fpsSelect = getEl('fps-select');
  if (fpsSelect) {
    fpsSelect.addEventListener('change', async () => {
      const nextFps = Number(fpsSelect.value);
      if (Number.isFinite(nextFps) && nextFps > 0) {
        appState.fps = nextFps;
        saveSession({ fps: appState.fps });
        updatePreviewFormatBadge();
        await initializeOrSwitchCamera({
          resetFresh: false,
          preferredDeviceId: appState.selectedDeviceId,
          allowRearFallback: false,
        });
      }
    });
  }


  const reapplyBtn = getEl('reapply-controls-btn');
  if (reapplyBtn) {
    reapplyBtn.addEventListener('click', async () => {
      if (!appState.track) return;
      const updated = await reapplyDesiredState(appState.track);
      if (updated) {
        appState.settings = updated;
      }
      updatePreviewFormatBadge();
      showToast('Restricciones del sensor reaplicadas.');
    });
  }

  const saveProfileBtn = getEl('save-profile-btn');
  const profileNameInput = getEl('profile-name-input');
  if (saveProfileBtn) {
    saveProfileBtn.addEventListener('click', () => {
      const rawName = profileNameInput ? profileNameInput.value.trim() : '';
      const name = rawName || `Perfil ${appState.profiles.length + 1}`;
      const sensorState = collectProfileSensorState({
        capabilities: appState.capabilities,
        state: sensorViewState(),
        groups: SENSOR_GROUPS,
        excluded: EXCLUDED_SENSOR_KEYS,
      });
      const snapshot = buildCurrentProfileSnapshot(name, {
        resolutionId: appState.resolutionId,
        fps: appState.fps,
        bitrateKbps: appState.bitrateKbps,
        codec: appState.codec,
        deviceId: appState.selectedDeviceId,
        deviceLabel: currentCameraLabel(),
        sensorValues: sensorState.sensorValues,
        modeValues: sensorState.modeValues,
      });
      const existingIdx = appState.profiles.findIndex((p) => p.name === name);
      if (existingIdx >= 0) {
        appState.profiles[existingIdx] = snapshot;
      } else {
        appState.profiles.push(snapshot);
      }
      saveProfilesToLocalStorage();
      refreshProfileSelectOptions(name);
      showToast(`Perfil "${name}" guardado.`);
    });
  }

  const applyProfileBtn = getEl('apply-profile-btn');
  const profileSelect = getEl('profile-select');
  if (applyProfileBtn) {
    applyProfileBtn.addEventListener('click', async () => {
      const idx = profileSelect ? Number(profileSelect.value) : -1;
      const profile = Number.isInteger(idx) && idx >= 0 ? appState.profiles[idx] : null;
      if (!profile) {
        showToast('Selecciona un perfil de la lista.');
        return;
      }

      const notes = [];
      let codecChanged = false;
      if (profile.codec && profile.codec !== appState.codec) {
        appState.codec = profile.codec;
        codecChanged = true;
        const codecSel = getEl('codec-select');
        if (codecSel) codecSel.value = appState.codec;
      }

      if (typeof profile.resolutionId === 'string' && profile.resolutionId) {
        appState.resolutionId = profile.resolutionId;
        const resSelect = getEl('resolution-select');
        if (resSelect) resSelect.value = appState.resolutionId;
      }
      if (typeof profile.fps === 'number' && profile.fps > 0) {
        appState.fps = profile.fps;
        const fpsSel = getEl('fps-select');
        if (fpsSel) fpsSel.value = String(appState.fps);
      }
      if (typeof profile.bitrateKbps === 'number' && profile.bitrateKbps > 0) {
        appState.bitrateKbps = profile.bitrateKbps;
        const brSel = getEl('bitrate-select');
        if (brSel) brSel.value = String(appState.bitrateKbps);
        if (
          appState.emitterPeerController &&
          typeof appState.emitterPeerController.setMaxBitrate === 'function'
        ) {
          await appState.emitterPeerController.setMaxBitrate(appState.bitrateKbps);
        }
      }

      saveSession({
        resolutionId: appState.resolutionId,
        fps: appState.fps,
        bitrateKbps: appState.bitrateKbps,
        codec: appState.codec,
      });

      // Cámara del perfil: por identificador, luego por nombre; si no está, se mantiene la actual
      let targetDeviceId = appState.selectedDeviceId;
      if (profile.deviceId || profile.deviceLabel) {
        const devices = await listVideoInputs();
        const target = resolveProfileDevice(profile, devices, appState.selectedDeviceId);
        targetDeviceId = target.deviceId || appState.selectedDeviceId;
        if (target.matchedBy === 'ninguna') {
          notes.push('la cámara del perfil no está disponible, se mantuvo la actual');
        }
      }
      const cameraChanged = targetDeviceId !== appState.selectedDeviceId;

      await initializeOrSwitchCamera({
        resetFresh: cameraChanged,
        preferredDeviceId: targetDeviceId,
        allowRearFallback: false,
      });

      const result = await applyProfileToActiveCamera(
        profile,
        appState.capabilities,
        appState.settings
      );
      const readBack = readTrackCapabilitiesAndSettings(appState.track);
      appState.capabilities = readBack.capabilities || appState.capabilities;
      appState.settings = readBack.settings || appState.settings;
      renderActiveSensorControls();

      // Un cambio de códec exige una conexión nueva: el receptor reconecta solo
      if (codecChanged) {
        const ctrl = appState.emitterPeerController;
        if (ctrl && typeof ctrl.closeCalls === 'function') ctrl.closeCalls();
        notes.push('códec cambiado, el receptor se reconectará');
      }

      const extra = notes.length > 0 ? ` (${notes.join('; ')})` : '';
      showToast(`Perfil "${profile.name}" aplicado, ${result.appliedCount} parámetros${extra}.`, 4200);
    });
  }

  const exportProfilesBtn = getEl('export-profiles-btn');
  if (exportProfilesBtn) {
    exportProfilesBtn.addEventListener('click', () => {
      if (appState.profiles.length === 0) {
        showToast('No hay perfiles para exportar.');
        return;
      }
      exportProfilesToJsonFile(appState.profiles);
      showToast('Perfiles exportados a archivo .json.');
    });
  }

  const importProfilesBtn = getEl('import-profiles-btn');
  const importProfilesFile = getEl('import-profiles-file');
  if (importProfilesBtn && importProfilesFile) {
    importProfilesBtn.addEventListener('click', () => {
      importProfilesFile.value = '';
      importProfilesFile.click();
    });

    importProfilesFile.addEventListener('change', async () => {
      const file =
        importProfilesFile.files && importProfilesFile.files[0]
          ? importProfilesFile.files[0]
          : null;
      if (!file) return;

      try {
        const imported = await importProfilesFromJsonFile(file);
        if (imported.length === 0) {
          showToast('El archivo .json no contiene perfiles válidos.');
          return;
        }
        for (const prof of imported) {
          const idx = appState.profiles.findIndex((p) => p.name === prof.name);
          if (idx >= 0) {
            appState.profiles[idx] = prof;
          } else {
            appState.profiles.push(prof);
          }
        }
        saveProfilesToLocalStorage();
        refreshProfileSelectOptions(imported[imported.length - 1].name);
        showToast(`Importados ${imported.length} perfil(es) sin aplicar automáticamente.`);
      } catch (err) {
        showToast(
          `Error al importar JSON: ${err && err.message ? err.message : 'archivo inválido'}`
        );
      }
    });
  }

  const resetNativeBtn = getEl('reset-native-btn');
  if (resetNativeBtn) {
    resetNativeBtn.addEventListener('click', async () => {
      const id = appState.settings.deviceId || appState.selectedDeviceId;
      const all = { ...(loadSession().sensors || {}) };
      delete all[id];
      saveSession({ sensors: all });
      await initializeOrSwitchCamera({
        resetFresh: false,
        preferredDeviceId: appState.selectedDeviceId,
        allowRearFallback: false,
      });
      showToast('Sensores restablecidos a valores nativos.');
    });
  }

  const diagBtn = getEl('diag-btn');
  if (diagBtn) diagBtn.addEventListener('click', showDiagnostics);

  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState === 'visible') {
      appState.wakeLockSentinel = await requestScreenWakeLock(appState.wakeLockSentinel);
      updateWakeLockBadge(
        Boolean(appState.wakeLockSentinel && !appState.wakeLockSentinel.released)
      );
      if (appState.track) {
        const updated = await reapplyDesiredState(appState.track);
        if (updated) {
          appState.settings = updated;
        }
        updatePreviewFormatBadge();
        notifyRemote('state');
      }
    } else {
      updateWakeLockBadge(false);
    }
  });
}

export async function initApp() {
  const route = parseRouteParams(window.location.search);
  appState.mode = route.mode;

  const obsApp = getEl('obs-app');
  const emitterApp = getEl('emitter-app');

  if (route.mode === 'viewer') {
    if (document.documentElement) document.documentElement.classList.add('viewer-mode');
    if (emitterApp) emitterApp.classList.add('hidden');
    if (obsApp) obsApp.classList.remove('hidden');

    const targetRoomId = resolveRoomId(route.roomId, false);
    let currentPassword = route.password;

    if (!targetRoomId) {
      showAuthModal('Falta el parámetro ?id=SALA en la URL del receptor.');
      return;
    }

    const authForm = getEl('obs-auth-form');
    const authInput = getEl('obs-auth-input');
    const obsVideo = getEl('obs-video');

    if (obsVideo) {
      obsVideo.muted = true;
      obsVideo.playsInline = true;
    }

    const ensureViewerPlaying = () => {
      if (!obsVideo) return;
      if (obsVideo.paused || obsVideo.readyState < 2) {
        obsVideo.play().catch(() => {});
      }
    };

    const attachTrackListeners = (track) => {
      if (!track || track.__obsViewerBound) return;
      track.__obsViewerBound = true;
      track.addEventListener('unmute', ensureViewerPlaying);
      track.addEventListener('mute', ensureViewerPlaying);
    };

    const controller = startViewerAutoHealing({
      targetPeerId: targetRoomId,
      getPassword: () => currentPassword,
      peerConfig: getPeerConfig(),
      onStream: (remoteStream) => {
        hideAuthModal();
        if (!obsVideo || !remoteStream) return;

        if (obsVideo.srcObject !== remoteStream) {
          obsVideo.srcObject = remoteStream;
        }

        if (typeof remoteStream.getTracks === 'function') {
          remoteStream.getTracks().forEach((t) => attachTrackListeners(t));
        }

        if (typeof remoteStream.addEventListener === 'function' && !remoteStream.__obsStreamBound) {
          remoteStream.__obsStreamBound = true;
          remoteStream.addEventListener('addtrack', (ev) => {
            if (ev && ev.track) {
              attachTrackListeners(ev.track);
            }
            if (obsVideo.srcObject !== remoteStream) {
              obsVideo.srcObject = remoteStream;
            }
            ensureViewerPlaying();
          });
        }

        ensureViewerPlaying();
      },
      onAuthRequired: (reason) => {
        showAuthModal(reason || 'Introduce la contraseña de la sala.');
      },
      onStateChange: (state) => {
        // Sin conexión activa no debe quedar el último cuadro congelado en la escena
        if (state !== 'streaming' && obsVideo && obsVideo.srcObject) {
          obsVideo.srcObject = null;
        }
      },
    });

    appState.viewerController = controller;

    if (authForm) {
      authForm.addEventListener('submit', (event) => {
        event.preventDefault();
        currentPassword = authInput ? authInput.value : '';
        const errEl = getEl('obs-auth-error');
        if (errEl) {
          errEl.textContent = 'Conectando...';
          errEl.classList.remove('hidden');
        }
        controller.retryNow(currentPassword);
      });
    }

    return;
  }

  if (obsApp) obsApp.classList.add('hidden');
  if (emitterApp) emitterApp.classList.remove('hidden');

  appState.roomId = persistRoomId(resolveRoomId(route.roomId, true));

  const s = loadSession();
  appState.roomPassword = route.password ?? s.password ?? '';
  appState.resolutionId = s.resolutionId || appState.resolutionId;
  appState.fps = s.fps || appState.fps;
  appState.bitrateKbps = s.bitrateKbps || appState.bitrateKbps;
  appState.codec = s.codec || 'auto';
  appState.powerSaver = Boolean(s.powerSaver);
  appState.remoteEnabled = Boolean(s.remoteEnabled) && appState.roomPassword.length > 0;
  appState.selectedDeviceId = s.deviceId || '';
  
  const roomIdInput = getEl('room-id-input');
  const roomPasswordInput = getEl('room-password-input');
  if (roomIdInput) roomIdInput.value = appState.roomId;
  if (roomPasswordInput) roomPasswordInput.value = appState.roomPassword;

  appState.profiles = loadProfilesFromLocalStorage();

  populateFormatSelectors();
  const codecSel = getEl('codec-select');
  if (codecSel) codecSel.value = appState.codec;
  const saverToggleInit = getEl('saver-toggle');
  if (saverToggleInit) saverToggleInit.checked = appState.powerSaver;
  applyPowerSaver();
  const remoteToggleInit = getEl('remote-toggle');
  if (remoteToggleInit) remoteToggleInit.checked = appState.remoteEnabled;
  updateRemoteStatus();
  refreshProfileSelectOptions();
  bindEmitterEvents();

  await initializeOrSwitchCamera({ resetFresh: true, allowRearFallback: true });
  setupEmitterPeer();
}

export function buildCurrentProfileSnapshot(profileName, state = {}) {
  const s = state && typeof state === 'object' ? state : {};
  const safeName =
    typeof profileName === 'string' && profileName.trim() !== ''
      ? profileName.trim()
      : 'Perfil sin nombre';

  return normalizeProfile(
    { ...s, name: safeName, createdAt: new Date().toISOString() },
    0,
    'Perfil sin nombre'
  );
}

export async function applyProfileToActiveCamera(profile) {
  const prof = profile && typeof profile === 'object' ? profile : {};
  const sensorValues = prof.sensorValues && typeof prof.sensorValues === 'object' ? prof.sensorValues : {};
  const modeValues = prof.modeValues && typeof prof.modeValues === 'object' ? prof.modeValues : {};
  if (!appState.track) return { appliedCount: 0 };
  const res = await restoreSensorState(appState.track, { ...modeValues, ...sensorValues });
  if (res.settings) appState.settings = res.settings;
  persistSensors();
  return { appliedCount: Object.keys(res.accepted || {}).length };
}

export function exportProfilesToJsonFile(profiles) {
  const list = Array.isArray(profiles) ? profiles : [];
  const payload = JSON.stringify(
    {
      app: 'Webcam P2P Persistente para OBS Studio (v2.1)',
      exportedAt: new Date().toISOString(),
      profiles: list,
    },
    null,
    2
  );

  const blob = new Blob([payload], { type: 'application/json' });
  const url = URL.createObjectURL(blob);

  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = 'obs-p2p-webcam-perfiles.json';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);

  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}

export function importProfilesFromJsonFile(file) {
  return new Promise((resolve, reject) => {
    if (!file) {
      reject(new Error('No se seleccionó ningún archivo.'));
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      try {
        const text = typeof reader.result === 'string' ? reader.result : '';
        const parsed = JSON.parse(text);
        const rawProfiles = Array.isArray(parsed)
          ? parsed
          : parsed && Array.isArray(parsed.profiles)
          ? parsed.profiles
          : [];

        const normalized = rawProfiles
          .map((item, idx) => normalizeProfile(item, idx, 'Perfil importado'))
          .filter(Boolean);

        resolve(normalized);
      } catch (err) {
        reject(new Error('JSON inválido o mal formado.'));
      }
    };

    reader.onerror = () => {
      reject(new Error('Error de lectura al procesar el archivo con FileReader.'));
    };

    reader.readAsText(file);
  });
}

export function setOledSaverActive(active) {
  const isActive = Boolean(active);
  const oledSaver = getEl('oled-saver');
  const localVideo = getEl('local-video');

  if (oledSaver) {
    oledSaver.classList.toggle('oled-saver--active', isActive);
    oledSaver.setAttribute('aria-hidden', isActive ? 'false' : 'true');
  }

  if (localVideo) {
    localVideo.classList.toggle('video-oled-hidden', isActive);
  }
}

export function showToast(message, durationMs = 2800) {
  const toastEl = getEl('toast');
  if (!toastEl) return;

  if (appState.toastTimer !== null) {
    clearTimeout(appState.toastTimer);
    appState.toastTimer = null;
  }

  toastEl.textContent = String(message || '');
  toastEl.classList.remove('hidden');
  toastEl.classList.add('toast--visible');

  const ms = Math.max(800, Number(durationMs) || 2800);
  appState.toastTimer = setTimeout(() => {
    appState.toastTimer = null;
    toastEl.classList.remove('toast--visible');
    toastEl.classList.add('hidden');
  }, ms);
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      initApp();
    });
  } else {
    initApp();
  }
}