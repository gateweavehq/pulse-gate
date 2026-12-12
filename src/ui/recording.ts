import type { SignalSample } from "../types";

let lastSessionTime = 0;

// Each session owns its buffers, including asynchronous writes after a new check starts.
export function recordStream(stream: MediaStream, started: number) {
  if (typeof MediaRecorder === "undefined") return;
  lastSessionTime = Math.max(started, lastSessionTime + 1);
  const id = new Date(lastSessionTime).toISOString().replace(/[:.]/g, "-").toLowerCase();
  const save = async (name: string, bytes: Uint8Array) =>
    window.pulsegate.saveRecording?.(id, name, bytes);
  const saveBlob = (name: string, blob: Blob) =>
    void blob.arrayBuffer().then(buffer => save(name, new Uint8Array(buffer))).catch(() => {});
  let queue = Promise.resolve();
  const samples: unknown[] = [];
  let recorder: MediaRecorder | undefined;
  try {
    recorder = new MediaRecorder(stream, { mimeType: "video/webm" });
    recorder.ondataavailable = ({ data }) => {
      if (!data.size) return;
      queue = queue.then(async () => {
        const bytes = new Uint8Array(await data.arrayBuffer());
        await save("video.webm", bytes);
      }).catch(() => {});
    };
    recorder.start(1000);
  } catch { recorder = undefined; }
  const video = document.createElement("video");
  video.muted = true;
  video.srcObject = stream;
  void video.play().catch(() => {});
  const canvas = document.createElement("canvas");
  canvas.width = 640;
  canvas.height = 480;
  const ctx = canvas.getContext("2d");
  let frame = 0;
  let code: number | null = null;
  const timer = setInterval(() => {
    if (!ctx || !video.videoWidth) return;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const name = `frame-${String(frame++).padStart(2, "0")}-code-${code ?? "none"}.jpg`;
    canvas.toBlob(blob => { if (blob) saveBlob(name, blob); }, "image/jpeg", 0.8);
  }, 1000);
  return {
    id,
    sample(s: SignalSample) {
      code = s.validationCode ?? null;
      samples.push({ t: Date.now() - started, code, status: s.status, pulse: s.pulseBpm, breath: s.breathRate });
    },
    stop(log: readonly string[], resolution: string, fps: number | null) {
      clearInterval(timer);
      video.srcObject = null;
      void save("log.json", new TextEncoder().encode(JSON.stringify({ id, resolution, fps, log: [...log].reverse(), samples }, null, 2))).catch(() => {});
      if (recorder && recorder.state !== "inactive") recorder.stop();
    },
  };
}
