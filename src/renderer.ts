// The sandboxed file:// page loads this and mockSignal as browser scripts.
type GateState = import("./types").GateState;
type SignalSample = import("./types").SignalSample;

const $ = (id: string): HTMLElement => document.getElementById(id)!;
const points: number[] = new Array(160).fill(0);
let state: GateState = "idle";
let lockedSince = 0;

// Plain-language guidance for the SDK's validation codes (SDK 3.5.0 ValidationCode).
const HINTS: Record<number, string> = {
  0: "Good. Hold still.",
  1: "No face found. Look at the camera.",
  2: "More than one face. Only you should be in view.",
  3: "Move to the centre of the picture.",
  4: "Adjust your distance to the camera.",
  5: "Too dark. Face a light.",
  6: "Too bright. Reduce the light on you or behind you.",
  7: "Chest not visible. Sit back a little so your shoulders show.",
  10: "Camera is adjusting…",
  11: "Camera frame rate is too low.",
  12: "Too much movement. Hold still.",
  13: "Too close. Move back.",
  14: "Too far. Move closer.",
  15: "Face too high in the picture. Sit a little lower or tilt the camera up.",
  16: "Face too low in the picture. Sit up or tilt the camera down.",
  17: "Look straight at the camera.",
};

// Which guide check each validation code belongs to, and what to show on the camera.
const CHECKS: Record<string, number[]> = {
  face: [1, 2], position: [3, 15, 16, 17], distance: [4, 13, 14], light: [5, 6], still: [12], camera: [10, 11],
};
const ARROWS: Record<number, string> = {
  3: "Move to the centre", 13: "Move back", 14: "Move closer", 15: "Sit lower",
  16: "Sit up", 17: "Look straight ahead", 12: "Hold still", 5: "More light", 6: "Less light",
};

const fmt = (value: number | null, digits: number) => value === null ? "—" : value.toFixed(digits);

// Debug view: what the measurement sees. Only reads; it never changes the decision flow.
const debug = {
  startedAt: 0, frames: 0, fps: 0, resolution: "—", status: "—", code: null as number | null,
  pulse: null as number | null, breath: null as number | null, lastSample: 0, log: [] as string[],
  timer: undefined as ReturnType<typeof setInterval> | undefined, counting: false, frameCallback: 0, note: "",
};

function debugLog(message: string): void {
  const at = debug.startedAt ? `${((Date.now() - debug.startedAt) / 1000).toFixed(1)}s` : "—";
  debug.log.unshift(`${at}  ${message}`);
  debug.log.length = Math.min(debug.log.length, 12);
  renderDebug();
}

function renderDebug(): void {
  const elapsed = debug.startedAt ? `${Math.min(30, (Date.now() - debug.startedAt) / 1000).toFixed(1)} / 30 s` : "—";
  const age = debug.lastSample ? `${((Date.now() - debug.lastSample) / 1000).toFixed(1)} s ago` : "—";
  $("hint").textContent = debug.code === null ? (debug.startedAt ? "Waiting for the first reading…" : "Start a real check to see the camera.")
    : HINTS[debug.code] ?? `Code ${debug.code}`;
  $("hint").className = "hint " + (debug.code === 0 ? "good" : debug.code === null ? "" : "warn");
  const code = debug.code;
  const failing = code === null ? undefined : Object.keys(CHECKS).find(name => CHECKS[name].includes(code));
  $("frame").className = "frame" + (code === 0 ? " good" : failing && failing !== "light" && failing !== "still" && failing !== "camera" ? " bad" : code === null ? "" : " warn");
  $("arrow").textContent = code === null ? "" : ARROWS[code] ?? "";
  $("dbg").textContent = [
    `time        ${elapsed}`,
    `camera      ${debug.resolution}`,
    `frames      ${debug.counting ? `${debug.fps} fps (measured)` : "—"}`,
    `sdk status  ${debug.status}`,
    `validation  ${debug.code === null ? "—" : debug.code}`,
    `pulse       ${fmt(debug.pulse, 0)} bpm`,
    `breathing   ${fmt(debug.breath, 1)} /min`,
    `last data   ${age}`,
  ].join("\n");
  $("log").textContent = debug.log.join("\n");
}

// Debug recording (opt-in with PULSEGATE_RECORD=1): video, one frame a second and the event log,
// saved by the main process into a local folder. Never part of a normal run.
let recordEnabled = false;
interface RecordingSession {
  id: string; recorder?: MediaRecorder; queue: Promise<void>;
  timer?: ReturnType<typeof setInterval>; samples: unknown[];
}
let rec: RecordingSession | undefined;

function save(session: string, name: string, data: ArrayBuffer | string): void {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
  void window.pulsegate?.saveRecording?.(session, name, bytes).catch(() => {});
}

function startRecording(stream: MediaStream, video: HTMLVideoElement): void {
  if (!recordEnabled || typeof MediaRecorder === "undefined") return;
  const session: RecordingSession = {
    id: new Date().toISOString().replace(/[:.]/g, "-").toLowerCase(), queue: Promise.resolve(), samples: [],
  };
  rec = session;
  try {
    session.recorder = new MediaRecorder(stream, { mimeType: "video/webm" });
    // Each one-second chunk is appended to video.webm as it arrives, in order, so closing the
    // window loses at most the last second.
    session.recorder.ondataavailable = event => {
      if (!event.data.size) return;
      const chunk = event.data;
      session.queue = session.queue.then(() => chunk.arrayBuffer()).then(buffer => save(session.id, "video.webm", buffer))
        .catch(() => {}); // One failed chunk must not drop the rest.
    };
    session.recorder.start(1000);
  } catch {
    session.recorder = undefined;
  }
  const canvas = document.createElement("canvas");
  canvas.width = 640;
  canvas.height = 480;
  let n = 0;
  session.timer = setInterval(() => {
    const ctx = canvas.getContext("2d");
    if (!ctx || !video.videoWidth) return;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const name = `frame-${String(n++).padStart(2, "0")}-code-${debug.code ?? "none"}.jpg`;
    canvas.toBlob(blob => { void blob?.arrayBuffer().then(buffer => save(session.id, name, buffer)); }, "image/jpeg", 0.8);
  }, 1000);
  debugLog(`recording to folder ${session.id}`);
}

// The log is written at once; the video is already on disk up to the last chunk.
function stopRecording(): void {
  const session = rec;
  if (!session) return;
  rec = undefined;
  clearInterval(session.timer);
  save(session.id, "log.json", JSON.stringify({ id: session.id, resolution: debug.resolution, fps: debug.fps,
    log: [...debug.log].reverse(), samples: session.samples }, null, 2));
  // stop() delivers the final chunk through ondataavailable; on close it may not arrive in time.
  const recorder = session.recorder;
  if (recorder && recorder.state !== "inactive") recorder.stop();
}

function attachPreview(stream: MediaStream): void {
  const video = $("preview") as unknown as HTMLVideoElement;
  if (!video || !("srcObject" in video)) return;
  video.srcObject = stream;
  void video.play?.().catch(() => {});
  const settings = stream.getVideoTracks?.()[0]?.getSettings?.();
  if (settings) {
    debug.resolution = `${settings.width ?? "?"}×${settings.height ?? "?"} @ ${fmt(settings.frameRate ?? null, 0)} fps requested`;
    debugLog(`camera opened ${debug.resolution}`);
  }
  if (typeof video.requestVideoFrameCallback === "function") {
    debug.counting = true;
    let count = 0;
    let since = performance.now();
    const tick = () => {
      if (video.srcObject !== stream) return;
      count++;
      const now = performance.now();
      if (now - since >= 1000) {
        debug.fps = Math.round((count * 1000) / (now - since));
        count = 0;
        since = now;
      }
      debug.frameCallback = video.requestVideoFrameCallback(tick);
    };
    debug.frameCallback = video.requestVideoFrameCallback(tick);
  }
  startRecording(stream, video);
}

function debugStart(): void {
  Object.assign(debug, { startedAt: Date.now(), frames: 0, fps: 0, resolution: "—", status: "—", code: null,
    pulse: null, breath: null, lastSample: 0, log: [], counting: false, note: "" });
  $("debug").hidden = false;
  clearInterval(debug.timer);
  debug.timer = setInterval(renderDebug, 500);
  debugLog("real check started");
}

function debugStop(reason: string): void {
  if (!debug.startedAt) return;
  clearInterval(debug.timer);
  debug.timer = undefined;
  const video = $("preview") as unknown as HTMLVideoElement;
  if (debug.frameCallback && typeof video?.cancelVideoFrameCallback === "function") video.cancelVideoFrameCallback(debug.frameCallback);
  debug.frameCallback = 0;
  if (video && "srcObject" in video) video.srcObject = null;
  drawFace(undefined);
  debug.counting = false;
  debugLog(reason);
  stopRecording();
  debug.startedAt = 0;
  renderDebug();
}

// Live guide: a box and dots around the face the SDK actually found, coloured by the current check.
function drawFace(points: [number, number][] | undefined): void {
  const canvas = $("marks") as unknown as HTMLCanvasElement;
  const video = $("preview") as unknown as HTMLVideoElement;
  const ctx = canvas?.getContext?.("2d");
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (!points?.length) return;
  const w = video?.videoWidth || 640;
  const h = video?.videoHeight || 480;
  const big = points.some(([x, y]) => x > 1.5 || y > 1.5);
  const sx = canvas.width / (big ? w : 1);
  const sy = canvas.height / (big ? h : 1);
  const xs = points.map(p => p[0] * sx);
  const ys = points.map(p => p[1] * sy);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const pad = (x1 - x0) * 0.15;
  const color = debug.code === 0 ? "#22ff88" : debug.code !== null && [3, 13, 14, 15, 16, 17, 4].includes(debug.code) ? "#ff5c5c" : "#ffb224";
  ctx.strokeStyle = ctx.fillStyle = color;
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.roundRect?.(x0 - pad, y0 - pad * 1.6, x1 - x0 + 2 * pad, y1 - y0 + 2.4 * pad, 18);
  ctx.stroke();
  ctx.globalAlpha = 0.8;
  for (let i = 0; i < xs.length; i++) ctx.fillRect(xs[i] - 1.5, ys[i] - 1.5, 3, 3);
  ctx.globalAlpha = 1;
  // Line from the face centre to the target centre shows which way to move.
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, tx = canvas.width / 2, ty = canvas.height * 0.4;
  if (Math.hypot(cx - tx, cy - ty) > canvas.width * 0.06) {
    ctx.setLineDash([10, 8]);
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(tx, ty);
    ctx.stroke();
    ctx.setLineDash([]);
  }
}

function debugSample(s: SignalSample): void {
  if (!debug.startedAt) return;
  debug.lastSample = Date.now();
  rec?.samples.push({ t: Date.now() - debug.startedAt, code: s.validationCode ?? null, status: s.status,
    pulse: s.pulseBpm, breath: s.breathRate });
  if (s.note && s.note !== debug.note) {
    debug.note = s.note;
    debugLog(`auto: ${s.note}`);
  }
  if (s.status && s.status !== debug.status) {
    debug.status = s.status;
    debugLog(`sdk ${s.status}`);
  }
  const code = s.validationCode ?? null;
  if (code !== debug.code) {
    debug.code = code;
    if (code !== null) debugLog(`${s.validation}: ${HINTS[code] ?? ""}`);
  }
  drawFace(code === 1 ? undefined : s.landmarks);
  if (s.pulseBpm !== null && debug.pulse === null) debugLog(`first pulse ${fmt(s.pulseBpm, 0)} bpm`);
  if (s.breathRate !== null && debug.breath === null) debugLog(`first breathing ${fmt(s.breathRate, 1)} /min`);
  debug.pulse = s.pulseBpm;
  debug.breath = s.breathRate;
}

function setState(next: GateState, label: string): void {
  state = next;
  const pill = $("pill");
  pill.textContent = label;
  pill.className = "pill " + (next === "approved" ? "ok" : next === "rejected" ? "no" : "wait");
  $("approve").toggleAttribute("disabled", next !== "challenge");
}

function drawWave(): void {
  const canvas = $("wave") as unknown as HTMLCanvasElement;
  const ctx = canvas.getContext("2d")!;
  const { width, height } = canvas;
  ctx.clearRect(0, 0, width, height);
  ctx.strokeStyle = state === "approved" ? "#22ff88" : state === "rejected" ? "#ff5c5c" : "#ffb224";
  ctx.lineWidth = 3;
  ctx.lineJoin = "round";
  ctx.beginPath();
  points.forEach((p, i) => {
    const x = (i / (points.length - 1)) * width;
    const y = height / 2 - p * (height / 2 - 4);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();
}

function onSample(s: SignalSample): void {
  points.push(s.waveform);
  points.shift();
  drawWave();
  $("metrics").textContent = `pulse ${fmt(s.pulseBpm, 0)} bpm · breath ${fmt(s.breathRate, 1)}/min · ${s.validation}`;
  $("pv").textContent = fmt(s.pulseBpm, 0);
  $("bv").textContent = fmt(s.breathRate, 0);
  debugSample(s);
  if (s.pulseBpm !== null && state === "waiting") {
    if (!lockedSince) lockedSince = Date.now();
    if (Date.now() - lockedSince > 2000) {
      setState("challenge", "Decide");
      $("prompt").textContent = "Choose Approve or Reject.";
    }
  }
}

function boot(): void {
  const mock = new MockSignal();
  const real = $("real") as HTMLInputElement;
  const start = $("start") as HTMLButtonElement;
  let active: import("./types").RealSignal | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let available = false;
  let unavailable = true;
  function showMock() {
    $("mode").textContent = unavailable ? "Mock · real measurement unavailable" : "Mock signal mode";
  }
  function stop() {
    clearTimeout(deadline);
    const signal = active;
    active = undefined;
    signal?.stop();
    mock.stop();
    start.disabled = false;
    real.disabled = !available;
  }
  function endReal(signal: import("./types").RealSignal | undefined, failed: boolean, detail?: string) {
    if (active !== signal) return;
    debugStop(failed ? `stopped: ${detail || "measurement unavailable"}` : "30-second window ended");
    stop();
    real.checked = false;
    unavailable = failed;
    showMock();
    $("metrics").textContent = "pulse — bpm · breath —/min";
    $("pv").textContent = $("bv").textContent = "—";
    setState("idle", "Idle");
    $("prompt").textContent = failed ? "Real measurement unavailable. Start a new check to simulate." : "30-second measurement window ended.";
  }
  showMock();
  window.pulsegate?.config().then(config => {
    available = config.realAvailable && !!window.createRealSignal;
    recordEnabled = !!config.record;
    unavailable = !available;
    real.disabled = !available || start.disabled;
    showMock();
  }).catch(showMock);
  start.addEventListener("click", async () => {
    if (start.disabled) return;
    lockedSince = 0;
    points.fill(0);
    drawWave();
    $("metrics").textContent = "pulse — bpm · breath —/min";
    $("pv").textContent = $("bv").textContent = "—";
    start.disabled = real.disabled = true;
    setState("waiting", "Measuring");
    const useReal = real.checked && available;
    $("wave").hidden = useReal;
    if (!useReal) {
      $("debug").hidden = true;
      showMock();
      $("prompt").textContent = "Waiting for simulated signals…";
      mock.start(onSample);
      return;
    }
    $("mode").textContent = "Starting real measurement…";
    $("prompt").textContent = "Waiting for camera and signal…";
    let signal: import("./types").RealSignal;
    try {
      signal = window.createRealSignal!();
    } catch {
      endReal(undefined, true);
      return;
    }
    active = signal;
    debugStart();
    deadline = setTimeout(() => endReal(signal, false), 30_000);
    try {
      await signal.start(sample => {
        if (active === signal) onSample(sample);
      }, detail => endReal(signal, true, detail), stream => {
        if (active === signal) attachPreview(stream);
      });
      if (active === signal) $("mode").textContent = "Real measurement";
    } catch {
      endReal(signal, true);
    }
  });
  $("approve").addEventListener("click", () => {
    const wasReal = !!active;
    debugStop("approved");
    stop();
    real.checked = false;
    if (wasReal) $("mode").textContent = "Real measurement ended";
    setState("approved", wasReal ? "Approved" : "Approved (mock)");
    $("prompt").textContent = wasReal ? "Measurement stopped. Approval recorded locally." : "Simulated approval recorded.";
  });
  $("reject").addEventListener("click", () => {
    debugStop("rejected");
    if (active) $("mode").textContent = "Real measurement ended";
    stop();
    real.checked = false;
    setState("rejected", "Rejected");
    $("prompt").textContent = "Approval refused";
  });
  window.addEventListener("pagehide", () => { debugStop("window closed"); stop(); });
  drawWave();
}

boot();
