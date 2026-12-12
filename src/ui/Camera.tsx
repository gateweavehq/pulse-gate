import { useEffect, useRef } from "react";
import { Camera as CameraIcon } from "lucide-react";
import type { Controller, Snapshot } from "./controller";
import { drawFace } from "./face";
import { HINTS } from "./guidance";

export function Camera({ state, controller }: { state: Snapshot; controller: Controller }) {
  const video = useRef<HTMLVideoElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const { stream, code, landmarks } = state;
  useEffect(() => {
    const el = video.current;
    if (!stream || !el) return;
    el.srcObject = stream;
    void el.play().catch(() => {});
    let frame = 0, frames = 0, since = performance.now();
    const tick = (now: number) => {
      frames++;
      if (now - since >= 1000) {
        controller.setFps(stream, Math.round(1000 * frames / (now - since)));
        frames = 0;
        since = now;
      }
      frame = el.requestVideoFrameCallback(tick);
    };
    if (el.requestVideoFrameCallback) frame = el.requestVideoFrameCallback(tick);
    return () => {
      el.cancelVideoFrameCallback?.(frame);
      el.srcObject = null;
    };
  }, [stream, controller]);
  useEffect(() => {
    if (canvas.current && video.current) drawFace(canvas.current, video.current, landmarks, code);
  }, [landmarks, code]);
  const guide = code === 0 ? "good" : code !== null && [1, 2, 3, 4, 13, 14, 15, 16, 17].includes(code) ? "bad" : "warn";
  return <figure className="camera">
    <div className={`frame ${guide}`}>
      <video ref={video} muted autoPlay playsInline />
      <canvas ref={canvas} width="640" height="480" />
      <svg viewBox="0 0 400 300" preserveAspectRatio="none" aria-hidden="true">
        <ellipse cx="200" cy="120" rx="62" ry="80" />
        <path d="M90 262 Q200 218 310 262" strokeDasharray="6 5" />
      </svg>
    </div>
    <figcaption role="status"><CameraIcon />{code === null ? "Waiting for the first reading…" : HINTS[code] ?? `Validation code ${code}`}</figcaption>
  </figure>;
}
