// The sandboxed file:// page loads this and mockSignal as browser scripts.
type GateState = import("./types").GateState;
type SignalSample = import("./types").SignalSample;

const $ = (id: string): HTMLElement => document.getElementById(id)!;
const points: number[] = new Array(160).fill(0);
let state: GateState = "idle";
let lockedSince = 0;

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
  $("metrics").textContent = `pulse ${s.pulseBpm ?? "—"} bpm · breath ${s.breathRate ?? "—"}/min · ${s.validation}`;
  if (s.pulseBpm !== null && state === "waiting") {
    if (!lockedSince) lockedSince = Date.now();
    if (Date.now() - lockedSince > 2000) {
      setState("challenge", "● Challenge");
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
  function endReal(signal: import("./types").RealSignal | undefined, failed: boolean) {
    if (active !== signal) return;
    stop();
    real.checked = false;
    unavailable = failed;
    showMock();
    $("metrics").textContent = "pulse — bpm · breath —/min";
    setState("idle", "● Idle");
    $("prompt").textContent = failed ? "Real measurement unavailable. Start a new check to simulate." : "30-second measurement window ended.";
  }
  showMock();
  window.pulsegate?.config().then(config => {
    available = config.realAvailable && !!window.createRealSignal;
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
    start.disabled = real.disabled = true;
    setState("waiting", "● Waiting");
    const useReal = real.checked && available;
    $("wave").hidden = useReal;
    if (!useReal) {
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
    deadline = setTimeout(() => endReal(signal, false), 30_000);
    try {
      await signal.start(sample => {
        if (active === signal) onSample(sample);
      }, () => endReal(signal, true));
      if (active === signal) $("mode").textContent = "Real measurement";
    } catch {
      endReal(signal, true);
    }
  });
  $("approve").addEventListener("click", () => {
    const wasReal = !!active;
    stop();
    real.checked = false;
    if (wasReal) $("mode").textContent = "Real measurement ended";
    setState("approved", wasReal ? "✓ Approved" : "✓ Mock approved");
    $("prompt").textContent = wasReal ? "Measurement stopped. Approval recorded locally." : "Simulated approval recorded.";
  });
  $("reject").addEventListener("click", () => {
    if (active) $("mode").textContent = "Real measurement ended";
    stop();
    real.checked = false;
    setState("rejected", "✕ Rejected");
    $("prompt").textContent = "Approval refused";
  });
  window.addEventListener("pagehide", stop);
  drawWave();
}

boot();
