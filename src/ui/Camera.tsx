import { useEffect, useRef } from "react";
import { Camera as CameraIcon } from "lucide-react";
import type { Controller, Snapshot } from "./controller";
import { drawFace, faceGuide } from "./face";
import { HINTS } from "./guidance";

export function Camera({ state, controller }: { state: Snapshot; controller: Controller }) {
  const video = useRef<HTMLVideoElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const { stream, code, landmarks } = state;
  useEffect(() => {
    const el = video.current;
    if (!stream || !el) return;
    return controller.attachPreview(el, stream);
  }, [stream, controller]);
  useEffect(() => {
    if (canvas.current && video.current) drawFace(canvas.current, video.current, landmarks, code);
  }, [landmarks, code]);
  return <figure className="camera">
    <div className={`frame ${faceGuide(code)}`}>
      <video ref={video} muted autoPlay playsInline />
      <canvas ref={canvas} width="640" height="480" />
      <svg viewBox="0 0 400 300" preserveAspectRatio="none" aria-hidden="true">
        <ellipse cx="200" cy="120" rx="62" ry="80" />
        <path d="M90 262 Q200 218 310 262" strokeDasharray="6 5" />
      </svg>
      <span className="frame-label">The picture follows your face</span>
    </div>
    <figcaption role="status"><CameraIcon />{code === null ? "Waiting for the first reading…" : HINTS[code] ?? `Validation code ${code}`}</figcaption>
  </figure>;
}
