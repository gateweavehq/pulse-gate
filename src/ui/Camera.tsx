import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Camera as CameraIcon, CameraOff } from "lucide-react";
import type { Controller, Snapshot } from "./controller";
import { drawFace, faceGuide } from "./face";
import { HINTS } from "./guidance";

export function Camera({ state, controller }: { state: Snapshot; controller: Controller }) {
  const video = useRef<HTMLVideoElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const [closed, setClosed] = useState(false);
  const { stream, code, landmarks, wasReal } = state;
  const verified = state.phase === "verified";
  useEffect(() => {
    const el = video.current;
    if (stream && el) return controller.attachPreview(el, stream);
  }, [stream, controller]);
  useEffect(() => {
    // With motion disabled the preview has no animationend event.
    if (verified && globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      controller.releasePreview();
      setClosed(true);
    }
  }, [verified, controller]);
  useLayoutEffect(() => {
    if (!canvas.current || !video.current) return;
    drawFace(canvas.current, video.current, landmarks, code);
    if (!landmarks?.length) return;
    const xs = landmarks.map(([x]) => x);
    const ys = landmarks.map(([, y]) => y);
    const x = (Math.min(...xs) + Math.max(...xs)) / 2;
    const y = (Math.min(...ys) + Math.max(...ys)) / 2;
    // The preview is mirrored, while SDK landmarks are in input-frame pixels.
    const normalized = landmarks.every(([px, py]) => px <= 1.5 && py <= 1.5);
    const width = normalized ? 1 : video.current.videoWidth || 640;
    const height = normalized ? 1 : video.current.videoHeight || 480;
    frame.current?.style.setProperty("--face-x", (100 - 100 * x / width) + "%");
    frame.current?.style.setProperty("--face-y", (100 * y / height) + "%");
  }, [landmarks, code]);
  return <figure className="camera" data-simulated={!wasReal} data-verified={verified}>
    <figcaption role="status">
      <span className="camera-on" aria-hidden={verified}><CameraIcon />{wasReal ? (stream ? "Camera on" : "Opening camera…") : "Simulated view"}</span>
      {verified && <span className="camera-off"><CameraOff />Camera off · live presence signal detected</span>}
    </figcaption>
    {!closed && <div className="camera-collapse"><div className="camera-clip">
      <div ref={frame} className={`frame ${faceGuide(code)}`} onAnimationEnd={event => {
        if (verified && event.target === event.currentTarget) {
          controller.releasePreview();
          setClosed(true);
        }
      }}>
        {wasReal && <><video ref={video} muted autoPlay playsInline /><canvas ref={canvas} width="640" height="480" /></>}
        <svg viewBox="0 0 400 300" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
          <ellipse cx="200" cy="120" rx="62" ry="80" />
          <path d="M90 262 Q200 218 310 262" strokeDasharray="6 5" />
        </svg>
        {wasReal && !(state.challenge && code === 0) && <span className="frame-label">{state.previewOnly ? "Turn on a light facing you." : code === null ? "Waiting for a clear view…" : HINTS[code] ?? `Validation code ${code}`}</span>}
      </div>
    </div></div>}
  </figure>;
}
