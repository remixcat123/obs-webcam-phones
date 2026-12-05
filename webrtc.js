import { getPeerConfig } from './config.js';
import { checkRemoteAccess, createRateLimiter, parseIncoming } from './remote.js';

function getPeerConstructor() {
  if (typeof Peer === 'function') {
    return Peer;
  }
  if (typeof globalThis !== 'undefined' && typeof globalThis.Peer === 'function') {
    return globalThis.Peer;
  }
  return null;
}

export const callLog = [];
function logCall(msg) {
  const t = new Date().toISOString().slice(11, 19);
  callLog.push(`${t} ${msg}`);
  if (callLog.length > 60) callLog.shift();
}

function hasValidVideoStream(stream) {
  if (!stream || typeof stream.getVideoTracks !== 'function') {
    return false;
  }
  return stream.getVideoTracks().some((t) => t && t.readyState === 'live');
}

export async function applySenderEncodingParams(peerConnection, bitrateKbps) {
  if (!peerConnection || typeof peerConnection.getSenders !== 'function') {
    return;
  }

  const numericBitrate = Number(bitrateKbps);
  const maxBitrateBps =
    Number.isFinite(numericBitrate) && numericBitrate > 0
      ? Math.round(numericBitrate * 1000)
      : undefined;

  const senders = peerConnection.getSenders();
  for (const sender of senders) {
    if (!sender || !sender.track || sender.track.kind !== 'video') {
      continue;
    }
    if (
      typeof sender.getParameters !== 'function' ||
      typeof sender.setParameters !== 'function'
    ) {
      continue;
    }

    const params = sender.getParameters() || {};
    const encodings =
      Array.isArray(params.encodings) && params.encodings.length > 0
        ? params.encodings.map((enc) => ({ ...enc }))
        : [{}];

    for (const enc of encodings) {
      if (maxBitrateBps !== undefined) {
        enc.maxBitrate = maxBitrateBps;
      }
    }

    const updatedParams = {
      ...params,
      encodings,
      degradationPreference: 'maintain-framerate',
    };

    try {
      await sender.setParameters(updatedParams);
    } catch (_) {
      try {
        await sender.setParameters({
          ...params,
          encodings,
        });
      } catch (_) {}
    }
  }
}

export async function replaceActiveVideoTrack(peerConnection, newTrack) {
  if (!peerConnection || typeof peerConnection.getSenders !== 'function') {
    return false;
  }

  if (newTrack) {
    newTrack.enabled = true;
  }

  const senders = peerConnection.getSenders();
  let replaced = false;

  for (const sender of senders) {
    if (!sender) continue;
    const isVideoSender =
      (sender.track && sender.track.kind === 'video') ||
      (!sender.track && newTrack && newTrack.kind === 'video');

    if (!isVideoSender) continue;

    if (typeof sender.replaceTrack === 'function') {
      try {
        await sender.replaceTrack(newTrack || null);
        replaced = true;
      } catch (_) {
        // Evita dejar colgada la llamada si un sender no admite replaceTrack directamente
      }
    }
  }

  return replaced;
}

export function videoCodecsFromSdp(sdp) {
  if (!sdp) return [];
  let inVideo = false;
  let order = [];
  const names = {};
  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith("m=")) {
      inVideo = line.startsWith("m=video");
      if (inVideo) order = line.split(" ").slice(3);
      continue;
    }
    if (!inVideo) continue;
    const m = /^a=rtpmap:(\d+) (\S+)/.exec(line);
    if (m) names[m[1]] = m[2];
  }
  return [
    ...new Set(
      order
        .map((pt) => names[pt] || pt)
        .filter((n) => !/^(rtx|red|ulpfec|flexfec)/i.test(n))
    ),
  ];
}

// Recorta la sección de video de una oferta SDP para que solo quede el códec pedido
// (más sus RTX). Quien responde envía con el códec que ocupa el primer lugar en la
// OFERTA, así que cambiar solo la respuesta no basta.
export function restrictOfferToCodec(sdp, codec) {
  const result = { sdp, changed: false, kept: [], reason: "" };
  const want = codec === "h264" ? "H264" : codec === "vp8" ? "VP8" : null;
  if (!want || typeof sdp !== "string" || !sdp) {
    result.reason = "sin códec o sin SDP";
    return result;
  }

  const eol = sdp.includes("\r\n") ? "\r\n" : "\n";
  const lines = sdp.split(/\r?\n/);

  let start = -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].startsWith("m=")) {
      if (start >= 0) {
        end = i;
        break;
      }
      if (lines[i].startsWith("m=video")) start = i;
    }
  }
  if (start < 0) {
    result.reason = "la oferta no tiene m=video";
    return result;
  }

  const section = lines.slice(start, end);
  const pts = {};
  for (const l of section) {
    let m = /^a=rtpmap:(\d+) ([^/\s]+)/.exec(l);
    if (m) {
      pts[m[1]] = pts[m[1]] || {};
      pts[m[1]].name = m[2].toUpperCase();
    }
    m = /^a=fmtp:(\d+) (.*)$/.exec(l);
    if (m) {
      pts[m[1]] = pts[m[1]] || {};
      pts[m[1]].fmtp = m[2];
    }
  }

  const mParts = section[0].split(" ");
  const header = mParts.slice(0, 3);
  const order = mParts.slice(3);

  const keep = new Set(order.filter((pt) => pts[pt] && pts[pt].name === want));
  if (!keep.size) {
    result.reason = `la oferta no incluye ${want}`;
    return result;
  }
  for (const pt of order) {
    if (pts[pt] && pts[pt].name === "RTX") {
      const a = /apt=(\d+)/.exec(pts[pt].fmtp || "");
      if (a && keep.has(a[1])) keep.add(pt);
    }
  }

  const score = (pt) => {
    const f = (pts[pt] && pts[pt].fmtp) || "";
    let s = 0;
    if (/packetization-mode=1/.test(f)) s += 2;
    if (/profile-level-id=42e0/i.test(f)) s += 2;
    else if (/profile-level-id=42/i.test(f)) s += 1;
    return -s;
  };
  const primary = order.filter((pt) => keep.has(pt) && pts[pt].name === want);
  if (want === "H264") primary.sort((a, b) => score(a) - score(b));
  const rtx = order.filter((pt) => keep.has(pt) && pts[pt].name === "RTX");
  const finalOrder = [...primary, ...rtx];
  const drop = new Set(order.filter((pt) => !keep.has(pt)));

  const newSection = [];
  for (let i = 0; i < section.length; i += 1) {
    const l = section[i];
    if (i === 0) {
      newSection.push(`${header.join(" ")} ${finalOrder.join(" ")}`);
      continue;
    }
    const m = /^a=(?:rtpmap|fmtp|rtcp-fb):(\d+)\s/.exec(l);
    if (m && drop.has(m[1])) continue;
    newSection.push(l);
  }

  result.sdp = [...lines.slice(0, start), ...newSection, ...lines.slice(end)].join(eol);
  result.changed = true;
  result.kept = primary.map((pt) => `${pts[pt].name}#${pt}`);
  result.reason = "oferta recortada";
  return result;
}

function applyCodecPreference(pc, codec) {
  const info = { requested: codec, applied: false, reason: "", videoTransceivers: 0, errors: [], offerCodecs: [], answerCodecs: [] };
  if (!pc || !codec || codec === "auto") {
    info.reason = "auto";
    return info;
  }
  if (typeof pc.getTransceivers !== "function") {
    info.reason = "sin getTransceivers";
    return info;
  }

  const want = codec === "h264" ? "video/h264" : "video/vp8";
  const sources = [];
  if (typeof RTCRtpSender !== "undefined" && RTCRtpSender.getCapabilities) {
    sources.push(["sender", RTCRtpSender.getCapabilities("video")]);
  }
  if (typeof RTCRtpReceiver !== "undefined" && RTCRtpReceiver.getCapabilities) {
    sources.push(["receiver", RTCRtpReceiver.getCapabilities("video")]);
  }

  const videoTransceivers = pc
    .getTransceivers()
    .filter((tr) => tr.receiver && tr.receiver.track && tr.receiver.track.kind === "video");
  info.videoTransceivers = videoTransceivers.length;
  if (!videoTransceivers.length) {
    info.reason = "sin transceptor de video";
    return info;
  }

  for (const [name, caps] of sources) {
    if (!caps || !Array.isArray(caps.codecs)) continue;
    const wanted = caps.codecs.filter((c) => c.mimeType.toLowerCase() === want);
    if (!wanted.length) {
      info.errors.push(`${name}: no ofrece ${want}`);
      continue;
    }

    if (codec === "h264") {
      const score = (c) => {
        const f = c.sdpFmtpLine || "";
        let s = 0;
        if (/packetization-mode=1/.test(f)) s += 2;
        if (/profile-level-id=42e0/i.test(f)) s += 2;
        else if (/profile-level-id=42/i.test(f)) s += 1;
        return -s;
      };
      wanted.sort((a, b) => score(a) - score(b));
    }

    const helpers = caps.codecs.filter((c) => /\/(rtx|red|ulpfec|flexfec-03)$/i.test(c.mimeType));
    const ordered = [...wanted, ...helpers];
    for (const tr of videoTransceivers) {
      if (typeof tr.setCodecPreferences !== "function") {
        info.errors.push("sin setCodecPreferences");
        continue;
      }
      try {
        tr.setCodecPreferences(ordered);
        info.applied = true;
      } catch (e) {
        info.errors.push(`${name}: ${e && e.name ? e.name : "error"}`);
      }
    }
    if (info.applied) {
      info.reason = `aplicado (${name})`;
      break;
    }
  }

  if (!info.applied) info.reason = info.errors.join("; ") || "desconocido";
  return info;
}

export function createEmitterPeer(options = {}) {
  const {
    roomId,
    getPassword = () => "",
    getStream = () => null,
    getCodec = () => "auto",
    onCodecResult = null,
    bitrateKbps = 4000,
    peerConfig = {},
    onIncomingCall = null,
    onStatusChange = null,
    onError = null,
    getRemoteAccess = () => ({ enabled: false, password: "" }),
    onRemoteOpen = null,
    onRemoteMessage = null,
    onRemoteChange = null
  } = options || {};

  const PeerCtor = getPeerConstructor();
  if (!PeerCtor) {
    const err = new Error("PeerJS no está cargado en el entorno global.");
    if (typeof onError === "function") onError(err);
    throw err;
  }

  let currentBitrateKbps = Number(bitrateKbps) > 0 ? Number(bitrateKbps) : 4000;
  let destroyed = false;
  const activeCalls = new Set();

  const notifyStatus = (status, detail) => {
    if (!destroyed && typeof onStatusChange === "function") {
      onStatusChange(status, detail);
    }
  };

  const notifyError = (err) => {
    if (!destroyed && typeof onError === "function") {
      onError(err);
    }
  };

  notifyStatus("init", { roomId });

  const resolvedPeerConfig = getPeerConfig(peerConfig);
  const peer = roomId
    ? new PeerCtor(String(roomId), resolvedPeerConfig)
    : new PeerCtor(resolvedPeerConfig);

  const attachPeerConnectionHandlers = (call, pc) => {
    if (!pc || pc.__obsP2pBound) return;
    pc.__obsP2pBound = true;
    applySenderEncodingParams(pc, currentBitrateKbps);

    pc.addEventListener("connectionstatechange", () => {
      logCall(`pc ${pc.connectionState}`);
      if (destroyed) return;
      if (pc.connectionState === "connected") {
        notifyStatus("streaming", { activeCalls: activeCalls.size });
      } else if (
        pc.connectionState === "disconnected" ||
        pc.connectionState === "failed" ||
        pc.connectionState === "closed"
      ) {
        if (call) activeCalls.delete(call);
        notifyStatus(activeCalls.size > 0 ? "streaming" : "ready", {
          activeCalls: activeCalls.size
        });
      }
    });
  };

  const bindCallLifecycle = (call) => {
    if (!call) return;
    activeCalls.add(call);

    if (call.peerConnection) {
      attachPeerConnectionHandlers(call, call.peerConnection);
    }

    const cleanupCall = () => {
      activeCalls.delete(call);
      if (!destroyed) {
        notifyStatus(activeCalls.size > 0 ? "streaming" : "ready", {
          activeCalls: activeCalls.size
        });
      }
    };

    call.on("stream", () => {
      if (call.peerConnection) {
        attachPeerConnectionHandlers(call, call.peerConnection);
      }
      if (!destroyed) {
        notifyStatus("streaming", { activeCalls: activeCalls.size });
      }
    });
    call.on("close", cleanupCall);
    call.on("error", (callErr) => {
      cleanupCall();
      notifyError(callErr);
    });
  };

  peer.on("open", (id) => {
    if (destroyed) return;
    notifyStatus("ready", { peerId: id, activeCalls: activeCalls.size });
  });

  peer.on("call", (call) => {
    logCall(`llamada recibida (códec pedido: ${typeof getCodec === "function" ? getCodec() : "auto"})`);
    if (destroyed) {
      try {
        call.close();
      } catch (_) {}
      return;
    }

    if (typeof onIncomingCall === "function") {
      try {
        onIncomingCall(call);
      } catch (_) {}
    }

    const expectedPassword =
      typeof getPassword === "function" ? String(getPassword() || "") : "";
    const providedPassword =
      call && call.metadata && typeof call.metadata.password === "string"
        ? call.metadata.password
        : "";

    if (expectedPassword.length > 0 && providedPassword !== expectedPassword) {
      const authError = new Error("Contraseña de sala inválida o faltante.");
      authError.code = "INVALID_PASSWORD";
      try {
        if (
          call.peerConnection &&
          typeof call.peerConnection.close === "function"
        ) {
          call.peerConnection.close();
        }
        call.close();
      } catch (_) {}
      notifyError(authError);
      return;
    }

    const stream = typeof getStream === "function" ? getStream() : null;
    if (!hasValidVideoStream(stream)) {
      const streamError = new Error(
        "No hay MediaStream de video activo disponible para responder la llamada."
      );
      try {
        if (
          call.peerConnection &&
          typeof call.peerConnection.close === "function"
        ) {
          call.peerConnection.close();
        }
        call.close();
      } catch (_) {}
      notifyError(streamError);
      return;
    }

    stream.getVideoTracks().forEach((t) => {
      if (t) t.enabled = true;
    });

    bindCallLifecycle(call);

    // Recorta la oferta entrante al códec elegido ANTES de responder.
    // Usa una propiedad interna de PeerJS (call.options._payload.sdp), por eso va protegido.
    let offerRestriction = null;
    try {
      const wantedCodec = typeof getCodec === "function" ? getCodec() : "auto";
      const payload = call && call.options && call.options._payload;
      if (wantedCodec !== "auto" && payload && payload.sdp) {
        const offerObj = payload.sdp;
        const offerText = typeof offerObj === "string" ? offerObj : offerObj.sdp;
        const res = restrictOfferToCodec(offerText, wantedCodec);
        offerRestriction = { changed: res.changed, kept: res.kept, reason: res.reason };
        if (res.changed) {
          payload.sdp = typeof offerObj === "string" ? res.sdp : { ...offerObj, sdp: res.sdp };
        }
        logCall(`oferta: ${res.reason} ${res.kept.join(",")}`);
      } else if (wantedCodec !== "auto") {
        offerRestriction = { changed: false, kept: [], reason: "sin _payload.sdp en la llamada" };
        logCall("oferta: no se pudo acceder al SDP entrante");
      }
    } catch (e) {
      offerRestriction = { changed: false, kept: [], reason: `error: ${e && e.message}` };
      logCall(`oferta: error ${e && e.message}`);
    }

    try {
      call.answer(stream);
      if (call.peerConnection) {
        const pc = call.peerConnection;
        const codecInfo = applyCodecPreference(
          pc,
          typeof getCodec === "function" ? getCodec() : "auto"
        );
        codecInfo.offerRestriction = offerRestriction;
        pc.__codecInfo = codecInfo;   // el resultado queda ligado a ESTA conexión
        logCall(`answer: pedido=${codecInfo.requested} aplicado=${codecInfo.applied} (${codecInfo.reason})`);
        setTimeout(() => {
          try {
            codecInfo.offerCodecs = videoCodecsFromSdp(pc.remoteDescription && pc.remoteDescription.sdp);
            codecInfo.answerCodecs = videoCodecsFromSdp(pc.localDescription && pc.localDescription.sdp);
            logCall(`SDP oferta=[${codecInfo.offerCodecs}] respuesta=[${codecInfo.answerCodecs}]`);
          } catch (_) {}
        }, 1500);
        if (typeof onCodecResult === "function") onCodecResult(codecInfo);
      }
      if (call.peerConnection) {
        attachPeerConnectionHandlers(call, call.peerConnection);
      }
      if (typeof onIncomingCall === "function") {
        try {
          onIncomingCall(call);
        } catch (_) {}
      }
      notifyStatus("streaming", { activeCalls: activeCalls.size });
    } catch (answerErr) {
      activeCalls.delete(call);
      notifyError(answerErr);
    }
  });

  peer.on("disconnected", () => {
    if (destroyed) return;
    notifyStatus("init", { reconnecting: true });
    if (!peer.destroyed && typeof peer.reconnect === "function") {
      try {
        peer.reconnect();
      } catch (err) {
        notifyError(err);
      }
    }
  });

  peer.on("close", () => {
    activeCalls.clear();
    if (!destroyed) {
      notifyStatus("init", { closed: true });
    }
  });

  peer.on("error", (err) => {
    notifyError(err);
  });

  // ---------- Control remoto (conexiones de datos, sin video) ----------
  const remoteConns = new Set();
  const notifyRemoteChange = () => {
    if (!destroyed && typeof onRemoteChange === "function") onRemoteChange(remoteConns.size);
  };
  const sendTo = (conn, msg) => {
    try {
      if (conn && conn.open) conn.send(msg);
    } catch (_) {}
  };
  const readRemoteAccess = () => {
    try {
      return (typeof getRemoteAccess === "function" && getRemoteAccess()) || {};
    } catch (_) {
      return {};
    }
  };

  peer.on("connection", (conn) => {
    if (destroyed) {
      try {
        conn.close();
      } catch (_) {}
      return;
    }

    const meta = conn && conn.metadata && typeof conn.metadata === "object" ? conn.metadata : {};
    let access;
    if (meta.role !== "control") {
      access = { ok: false, code: "BAD_MESSAGE", message: "Conexión no reconocida." };
    } else {
      const cfg = readRemoteAccess();
      access = checkRemoteAccess({
        enabled: Boolean(cfg.enabled),
        expectedPassword: cfg.password,
        providedPassword: meta.password,
        activeCount: remoteConns.size
      });
    }
    logCall(`control remoto: ${access.ok ? "aceptado" : "rechazado " + access.code}`);

    if (!access.ok) {
      const refuse = () => {
        sendTo(conn, { t: "error", code: access.code, message: access.message });
        setTimeout(() => {
          try {
            conn.close();
          } catch (_) {}
        }, 150);
      };
      if (conn.open) refuse();
      else conn.on("open", refuse);
      return;
    }

    remoteConns.add(conn);
    const limiter = createRateLimiter({ ratePerSec: 40, burst: 60 });
    const reply = (msg) => sendTo(conn, msg);
    const drop = () => {
      if (remoteConns.delete(conn)) notifyRemoteChange();
    };
    let opened = false;
    const handleOpen = () => {
      if (opened) return;
      opened = true;
      notifyRemoteChange();
      if (typeof onRemoteOpen === "function") {
        try {
          onRemoteOpen(reply, conn);
        } catch (_) {}
      }
    };

    conn.on("open", handleOpen);
    conn.on("data", (data) => {
      if (destroyed) return;
      // El permiso se revalida en cada mensaje: puede apagarse con el control ya conectado
      if (!readRemoteAccess().enabled) {
        reply({ t: "error", code: "DISABLED", message: "El control remoto está desactivado en el teléfono." });
        try {
          conn.close();
        } catch (_) {}
        return;
      }
      if (!limiter.allow()) return;
      const msg = parseIncoming(data, { maxBytes: 2048, allowed: ["set", "bitrate", "sync", "ping"] });
      if (!msg || typeof onRemoteMessage !== "function") return;
      Promise.resolve()
        .then(() => onRemoteMessage(msg, reply, conn))
        .catch(() => {});
    });
    conn.on("close", drop);
    conn.on("error", drop);
    if (conn.open) handleOpen();
  });

  const remote = {
    count: () => remoteConns.size,
    broadcast: (msg) => {
      for (const c of remoteConns) sendTo(c, msg);
    },
    closeAll: (code, message) => {
      const list = [...remoteConns];
      remoteConns.clear();
      for (const c of list) {
        if (code) sendTo(c, { t: "error", code, message: message || code });
        setTimeout(() => {
          try {
            c.close();
          } catch (_) {}
        }, 150);
      }
      notifyRemoteChange();
    }
  };

  const setMaxBitrate = async (kbps) => {
    const numeric = Number(kbps);
    if (!Number.isFinite(numeric) || numeric <= 0) return;
    currentBitrateKbps = numeric;

    const tasks = [];
    for (const call of activeCalls) {
      if (call && call.peerConnection) {
        tasks.push(
          applySenderEncodingParams(call.peerConnection, currentBitrateKbps)
        );
      }
    }
    await Promise.allSettled(tasks);
  };

  const closeCalls = () => {
    for (const call of activeCalls) {
      try {
        call.close();
      } catch (_) {}
    }
    activeCalls.clear();
    // Una llamada puede haber salido de activeCalls por un "disconnected"
    // pasajero y seguir viva: se cierran también las que PeerJS conoce.
    try {
      const all = peer.connections || {};
      for (const list of Object.values(all)) {
        for (const conn of list) {
          try {
            conn.close();
          } catch (_) {}
        }
      }
    } catch (_) {}
    logCall("closeCalls");
  };

  const destroy = () => {
    if (destroyed) return;
    destroyed = true;

    for (const call of activeCalls) {
      try {
        call.close();
      } catch (_) {}
    }
    activeCalls.clear();

    try {
      peer.destroy();
    } catch (_) {}
  };

  return {
    peer,
    destroy,
    setMaxBitrate,
    closeCalls,
    remote
  };
}

export function startViewerAutoHealing(options = {}) {
  const {
    targetPeerId,
    getPassword = () => null,
    peerConfig = {},
    retryIntervalMs = 2500,
    onStream,
    onAuthRequired,
    onStateChange = null,
  } = options || {};

  const PeerCtor = getPeerConstructor();
  if (!PeerCtor) {
    throw new Error('PeerJS no está cargado en el entorno global.');
  }

  let stopped = false;
  let retryTimer = null;
  let noStreamWatchdogTimer = null;
  let peer = null;
  let activeCall = null;
  let hasActiveStream = false;
  let isCalling = false;
  let authNotified = false;
  let currentPasswordOverride;

  const interval = Math.max(500, Number(retryIntervalMs) || 2500);

  const emitState = (state) => {
    if (!stopped && typeof onStateChange === 'function') {
      onStateChange(state);
    }
  };

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const clearNoStreamWatchdog = () => {
    if (noStreamWatchdogTimer !== null) {
      clearTimeout(noStreamWatchdogTimer);
      noStreamWatchdogTimer = null;
    }
  };

  const cleanupCall = () => {
    clearNoStreamWatchdog();
    isCalling = false;
    hasActiveStream = false;
    if (activeCall) {
      try {
        activeCall.close();
      } catch (_) {}
      activeCall = null;
    }
  };

  const scheduleReconnect = () => {
    if (stopped) return;
    clearRetryTimer();
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!stopped) {
        attemptCall();
      }
    }, interval);
  };

  const getEffectivePassword = () => {
    if (currentPasswordOverride !== undefined) {
      return currentPasswordOverride;
    }
    return typeof getPassword === 'function' ? getPassword() : null;
  };

  const createSilentDummyStream = () => {
    if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
      const canvas = document.createElement('canvas');
      canvas.width = 2;
      canvas.height = 2;
      if (typeof canvas.captureStream === 'function') {
        const s = canvas.captureStream(1);
        if (s && s.getVideoTracks().length > 0) {
          return s;
        }
      }
    }
    return new MediaStream();
  };

  const attemptCall = () => {
    if (stopped || !targetPeerId) return;
    if (!peer || peer.destroyed || !peer.open) {
      emitState('connecting');
      scheduleReconnect();
      return;
    }
    if (isCalling || hasActiveStream) {
      return;
    }

    isCalling = true;
    emitState('calling');

    const pw = getEffectivePassword();
    const metadata = {
      password: pw !== null && pw !== undefined ? String(pw) : '',
    };

    let call = null;
    let streamReceived = false;

    try {
      call = peer.call(String(targetPeerId), createSilentDummyStream(), { metadata });
    } catch (_) {
      isCalling = false;
      emitState('retrying');
      scheduleReconnect();
      return;
    }

    if (!call) {
      isCalling = false;
      emitState('retrying');
      scheduleReconnect();
      return;
    }

    activeCall = call;

    const handleStreamLoss = (isAuthSuspect) => {
      if (stopped) return;
      const wasStreaming = streamReceived || hasActiveStream;
      cleanupCall();
      emitState('retrying');

      if (!wasStreaming && isAuthSuspect && !authNotified && typeof onAuthRequired === 'function') {
        authNotified = true;
        onAuthRequired('La sala requiere contraseña o la clave proporcionada no es válida.');
      }

      scheduleReconnect();
    };

    clearNoStreamWatchdog();
    noStreamWatchdogTimer = setTimeout(() => {
      if (!stopped && activeCall === call && !streamReceived) {
        handleStreamLoss(false);
      }
    }, Math.max(5000, interval * 2.5));

    call.on('stream', (remoteStream) => {
      if (stopped || activeCall !== call) return;
      clearNoStreamWatchdog();
      streamReceived = true;
      hasActiveStream = true;
      isCalling = false;
      authNotified = false;
      clearRetryTimer();
      emitState('streaming');

      if (remoteStream && typeof remoteStream.getVideoTracks === 'function') {
        remoteStream.getVideoTracks().forEach((track) => {
          track.addEventListener('ended', () => {
            if (!stopped && activeCall === call) {
              handleStreamLoss(false);
            }
          });
        });
      }

      if (typeof onStream === 'function' && remoteStream) {
        onStream(remoteStream);
      }
    });

    call.on('iceStateChanged', (iceState) => {
      if (stopped || activeCall !== call) return;
      if (iceState === 'failed' || iceState === 'disconnected') {
        handleStreamLoss(!streamReceived);
      }
    });

    call.on('close', () => {
      if (!stopped && activeCall === call) {
        handleStreamLoss(!streamReceived);
      }
    });

    call.on('error', () => {
      if (!stopped && activeCall === call) {
        handleStreamLoss(!streamReceived);
      }
    });

    const bindPcIceHandlers = (pc) => {
      if (!pc || pc.__viewerIceBound) return;
      pc.__viewerIceBound = true;

      pc.oniceconnectionstatechange = () => {
        if (stopped || activeCall !== call) return;
        const iceState = pc.iceConnectionState;
        if (iceState === 'failed' || iceState === 'disconnected') {
          handleStreamLoss(!streamReceived);
        }
      };

      pc.addEventListener('iceconnectionstatechange', () => {
        if (stopped || activeCall !== call) return;
        const iceState = pc.iceConnectionState;
        if (iceState === 'failed' || iceState === 'disconnected') {
          handleStreamLoss(!streamReceived);
        }
      });

      pc.addEventListener('connectionstatechange', () => {
        if (stopped || activeCall !== call) return;
        const state = pc.connectionState;
        if (state === 'failed' || state === 'disconnected' || state === 'closed') {
          handleStreamLoss(!streamReceived);
        }
      });
    };

    if (call.peerConnection) {
      bindPcIceHandlers(call.peerConnection);
    }
    call.on('stream', () => {
      if (call.peerConnection) {
        bindPcIceHandlers(call.peerConnection);
      }
    });
  };

  const initPeer = () => {
    if (stopped) return;
    emitState('connecting');

    const resolvedConfig = getPeerConfig(peerConfig);
    peer = new PeerCtor(resolvedConfig);

    peer.on('open', () => {
      if (stopped) return;
      emitState('connected');
      attemptCall();
    });

    peer.on('disconnected', () => {
      if (stopped) return;
      cleanupCall();
      emitState('reconnecting');
      if (peer && !peer.destroyed && typeof peer.reconnect === 'function') {
        try {
          peer.reconnect();
        } catch (_) {
          scheduleReconnect();
        }
      } else {
        scheduleReconnect();
      }
    });

    peer.on('close', () => {
      if (stopped) return;
      cleanupCall();
      emitState('retrying');
      scheduleReconnect();
    });

    peer.on('error', (err) => {
      if (stopped) return;
      const errType = err && err.type ? String(err.type) : '';
      const errMsg = err && err.message ? String(err.message).toLowerCase() : '';
      const isAuthError =
        errType.includes('auth') ||
        errMsg.includes('password') ||
        errMsg.includes('auth');

      cleanupCall();
      emitState('retrying');

      if (!hasActiveStream && isAuthError && !authNotified && typeof onAuthRequired === 'function') {
        authNotified = true;
        onAuthRequired(err.message || 'Autenticación requerida.');
      }

      scheduleReconnect();
    });
  };

  initPeer();

  const retryNow = (newPassword) => {
    if (stopped) return;
    if (newPassword !== undefined) {
      currentPasswordOverride = newPassword;
    }
    authNotified = false;
    clearRetryTimer();
    cleanupCall();

    if (!peer || peer.destroyed) {
      initPeer();
      return;
    }

    if (!peer.open && typeof peer.reconnect === 'function') {
      try {
        peer.reconnect();
      } catch (_) {}
    }

    attemptCall();
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearRetryTimer();
    cleanupCall();
    if (peer) {
      try {
        peer.destroy();
      } catch (_) {}
      peer = null;
    }
    emitState('stopped');
  };

  return {
    stop,
    retryNow,
  };
}

export async function collectWebRtcStats(peerConnection, prevSample = null) {
  const emptyResult = {
    resolution: 'N/A',
    fps: 0,
    bitrateKbps: 0,
    rttMs: null,
    limitReason: '',
    codecLabel: '',
    sample: prevSample || null,
  };

  if (!peerConnection || typeof peerConnection.getStats !== 'function') {
    return emptyResult;
  }

  let report;
  try {
    report = await peerConnection.getStats();
  } catch (_) {
    return emptyResult;
  }

  if (!report || typeof report.forEach !== 'function') {
    return emptyResult;
  }

  let resolution = 'N/A';
  let fps = 0;
  let totalBytesSent = 0;
  let totalFramesEncoded = 0;
  let sampleTimestamp = null;
  let rttMs = null;
  let limitReason = '';
  let encoderImpl = '';
  let codecId = '';
  const trackMap = new Map();
  const candidatePairs = [];

  report.forEach((stat) => {
    if (!stat || typeof stat !== 'object') return;
    if (stat.type === 'track' || stat.type === 'media-source') {
      if (stat.id) {
        trackMap.set(stat.id, stat);
      }
    }
    if (stat.type === 'candidate-pair') {
      candidatePairs.push(stat);
    }
  });

  report.forEach((stat) => {
    if (!stat || typeof stat !== 'object') return;

    if (stat.type === 'outbound-rtp' && (stat.kind === 'video' || stat.mediaType === 'video')) {
      if (typeof stat.qualityLimitationReason === 'string') {
        limitReason = stat.qualityLimitationReason;
      }
      if (typeof stat.encoderImplementation === 'string') encoderImpl = stat.encoderImplementation;
      if (stat.codecId) codecId = stat.codecId;
      if (typeof stat.bytesSent === 'number') {
        totalBytesSent += stat.bytesSent;
      }
      if (typeof stat.framesEncoded === 'number') {
        totalFramesEncoded += stat.framesEncoded;
      }
      if (
        typeof stat.timestamp === 'number' &&
        (sampleTimestamp === null || stat.timestamp > sampleTimestamp)
      ) {
        sampleTimestamp = stat.timestamp;
      }

      if (typeof stat.framesPerSecond === 'number' && stat.framesPerSecond > 0) {
        fps = Math.round(stat.framesPerSecond);
      }

      if (
        typeof stat.frameWidth === 'number' &&
        typeof stat.frameHeight === 'number' &&
        stat.frameWidth > 0 &&
        stat.frameHeight > 0
      ) {
        resolution = `${stat.frameWidth}x${stat.frameHeight}`;
      } else if (stat.trackId && trackMap.has(stat.trackId)) {
        const trackStat = trackMap.get(stat.trackId);
        if (
          typeof trackStat.frameWidth === 'number' &&
          typeof trackStat.frameHeight === 'number' &&
          trackStat.frameWidth > 0 &&
          trackStat.frameHeight > 0
        ) {
          resolution = `${trackStat.frameWidth}x${trackStat.frameHeight}`;
        }
      }
    }

    if (
      rttMs === null &&
      stat.type === 'remote-inbound-rtp' &&
      (stat.kind === 'video' || stat.mediaType === 'video') &&
      typeof stat.roundTripTime === 'number' &&
      stat.roundTripTime >= 0
    ) {
      rttMs = Math.round(stat.roundTripTime * 1000);
    }
  });

  let codecLabel = '';
  if (codecId && typeof report.get === 'function') {
    const c = report.get(codecId);
    if (c && typeof c.mimeType === 'string') {
      const name = c.mimeType.replace('video/', '');
      codecLabel = encoderImpl ? `${name} · ${encoderImpl}` : name;
    }
  }

  if (resolution === 'N/A' && typeof peerConnection.getSenders === 'function') {
    const videoSender = peerConnection
      .getSenders()
      .find((s) => s && s.track && s.track.kind === 'video');
    if (videoSender && videoSender.track && typeof videoSender.track.getSettings === 'function') {
      const trackSettings = videoSender.track.getSettings();
      if (
        trackSettings &&
        typeof trackSettings.width === 'number' &&
        typeof trackSettings.height === 'number' &&
        trackSettings.width > 0 &&
        trackSettings.height > 0
      ) {
        resolution = `${trackSettings.width}x${trackSettings.height}`;
      }
    }
  }

  const preferredPair =
    candidatePairs.find(
      (p) => (p.nominated || p.selected) && typeof p.currentRoundTripTime === 'number' && p.currentRoundTripTime >= 0
    ) ||
    candidatePairs.find(
      (p) =>
        (p.state === 'succeeded' || p.nominated || p.selected) &&
        typeof p.currentRoundTripTime === 'number' &&
        p.currentRoundTripTime >= 0
    ) ||
    candidatePairs.find(
      (p) => typeof p.currentRoundTripTime === 'number' && p.currentRoundTripTime >= 0
    );

  if (preferredPair) {
    rttMs = Math.round(preferredPair.currentRoundTripTime * 1000);
  }

  if (sampleTimestamp === null) {
    sampleTimestamp = performance.now();
  }

  let bitrateKbps = 0;
  if (
    prevSample &&
    typeof prevSample.timestamp === 'number' &&
    typeof prevSample.bytesSent === 'number' &&
    sampleTimestamp > prevSample.timestamp &&
    totalBytesSent >= prevSample.bytesSent
  ) {
    const deltaSeconds = (sampleTimestamp - prevSample.timestamp) / 1000;
    const deltaBytes = totalBytesSent - prevSample.bytesSent;
    if (deltaSeconds > 0) {
      bitrateKbps = Math.round((deltaBytes * 8) / deltaSeconds / 1000);
    }
  }

  if (
    fps === 0 &&
    prevSample &&
    typeof prevSample.timestamp === 'number' &&
    typeof prevSample.framesEncoded === 'number' &&
    sampleTimestamp > prevSample.timestamp &&
    totalFramesEncoded >= prevSample.framesEncoded
  ) {
    const deltaSeconds = (sampleTimestamp - prevSample.timestamp) / 1000;
    const deltaFrames = totalFramesEncoded - prevSample.framesEncoded;
    if (deltaSeconds > 0) {
      fps = Math.max(0, Math.round(deltaFrames / deltaSeconds));
    }
  }

  return {
    resolution,
    fps,
    bitrateKbps,
    rttMs,
    limitReason,
    codecLabel,
    sample: {
      timestamp: sampleTimestamp,
      bytesSent: totalBytesSent,
      framesEncoded: totalFramesEncoded,
    },
  };
}

export function describeConnection(pc) {
  const out = { state: pc.connectionState, codecInfo: pc.__codecInfo || null };
  try {
    out.currentLocalCodecs = videoCodecsFromSdp(pc.currentLocalDescription && pc.currentLocalDescription.sdp);
    out.currentRemoteCodecs = videoCodecsFromSdp(pc.currentRemoteDescription && pc.currentRemoteDescription.sdp);
  } catch (_) {}
  try {
    const s = pc.getSenders().find((x) => x.track && x.track.kind === "video");
    const p = s && s.getParameters();
    out.senderParamCodecs =
      p && p.codecs
        ? p.codecs.map((c) => c.mimeType + (c.sdpFmtpLine ? " [" + c.sdpFmtpLine + "]" : ""))
        : null;
  } catch (_) {}
  try {
    out.transceivers = pc.getTransceivers().map((t) => ({
      mid: t.mid,
      dir: t.direction,
      cur: t.currentDirection,
    }));
  } catch (_) {}
  return out;
}