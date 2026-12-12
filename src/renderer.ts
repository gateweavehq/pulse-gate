import { MockSignal } from "./mockSignal";
import type { GateState, SignalSample } from "./types";

declare const window: Window & {
  pulsegate?: { config(): Promise<{ hasApiKey: boolean; apiUrl: string }> };
};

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
  $("metrics").textContent =
    s.pulseBpm === null
      ? `stabilizing… (${s.validation})`
      : `pulse ${s.pulseBpm} bpm · breath ${s.breathRate}/min`;
  if (s.pulseBpm !== null && state === "waiting") {
    if (!lockedSince) lockedSince = Date.now();
    if (Date.now() - lockedSince > 2000) {
      setState("challenge", "● Challenge");
      $("prompt").textContent = "Blink twice to approve";
    }
  }
}

async function boot(): Promise<void> {
  const cfg = (await window.pulsegate?.config()) ?? { hasApiKey: false, apiUrl: "" };
  $("mode").textContent = cfg.hasApiKey ? "SmartSpectra key present" : "Mock signal mode (no API key)";
  // SmartSpectraSignal needs the key in the renderer (SDK design); deliver it
  // via a short-lived session token from the private service, never embed it.
  const signal = new MockSignal();
  $("start").addEventListener("click", () => {
    lockedSince = 0;
    setState("waiting", "● Waiting");
    $("prompt").textContent = "Look at the camera…";
    signal.start(onSample);
  });
  $("approve").addEventListener("click", () => {
    signal.stop();
    setState("approved", "✓ Live human");
    $("prompt").textContent = "Approved — token bound to action hash (mock)";
  });
  $("reject").addEventListener("click", () => {
    signal.stop();
    setState("rejected", "✕ Rejected");
    $("prompt").textContent = "Approval refused";
  });
  drawWave();
}

void boot();
