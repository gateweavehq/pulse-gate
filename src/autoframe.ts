import { Crop, OUT_W, OUT_H, drawCrop, outsideDeadband, stepCrop, targetCrop } from "./crop";
export { stepCrop, targetCrop } from "./crop";

// Auto-framing: the measurement sees a crop of the camera that keeps the face
// centred, with head and shoulders in view, so the person does not have to
// position themselves. The crop follows the SDK's face landmarks slowly, and
// holds still while the SDK reports a good frame, so that framing itself does
// not read as movement.

export interface AutoFrame {
  /** The framed stream to give the SDK and the preview. */
  stream: MediaStream;
  /** The current validation code: a good frame freezes the crop where it is. */
  setCode(code: number | null): void;
  /** Keep the measured coordinate system fixed for the duration of a turn. */
  holdCrop(held: boolean): void;
  /** Fresh landmarks in framed-stream pixels (call only when a new landmark packet arrives). */
  update(points: [number, number][] | undefined): void;
  /** Digital brightness gain applied to the framed image (1 = unchanged). */
  setGain(gain: number): void;
  stop(): void;
}

const POSITION_CODES = new Set([3, 4, 7, 13, 14, 15, 16]);

export function createAutoFrame(source: MediaStream, now = () => performance.now()): AutoFrame | undefined {
  if (typeof document === "undefined") return undefined;
  const video = document.createElement("video");
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx || typeof canvas.captureStream !== "function") return undefined;
  canvas.width = OUT_W;
  canvas.height = OUT_H;
  video.muted = true;
  video.playsInline = true;
  video.srcObject = source;
  void video.play().catch(() => {});

  let crop: Crop | undefined;
  let target: Crop | undefined;
  let locked = false;
  let stopped = false;
  let held = false;
  let handle = 0;
  let gain = 1;

  let lastFaceAt: number | undefined;
  const draw = () => {
    if (stopped) return;
    const sw = video.videoWidth;
    const sh = video.videoHeight;
    if (sw && sh) {
      target ??= targetCrop(sw, sh, undefined);
      crop ??= { ...target };
      if (lastFaceAt !== undefined && now() - lastFaceAt >= 1500) {
        target = targetCrop(sw, sh, undefined);
        locked = false;
      }
      if (!held) crop = stepCrop(crop, target);
      ctx.filter = gain === 1 ? "none" : `brightness(${gain})`;
      drawCrop(ctx, video, crop, sw, sh);
    }
    handle = typeof video.requestVideoFrameCallback === "function"
      ? video.requestVideoFrameCallback(draw)
      : requestAnimationFrame(draw);
  };
  draw();

  const stream = canvas.captureStream(30);
  let lostFace = false;
  const bigMove = (a: Crop, b: Crop) =>
    Math.abs(a.w - b.w) > 0.2 * b.w || Math.abs(a.x - b.x) > 0.15 * b.w || Math.abs(a.y - b.y) > 0.15 * b.w;
  return {
    stream,
    holdCrop(value) { held = value; },
    setCode(code) {
      // Hold the frame exactly where it is while the SDK is happy (stop easing too);
      // re-frame only for position problems or a lost face.
      if (code === 0 && !locked) {
        locked = true;
        if (crop) target = { ...crop };
      } else if (code !== null && (POSITION_CODES.has(code) || code === 1)) {
        locked = false;
      }
      lostFace = code === 1;
    },
    update(points) {
      const sw = video.videoWidth;
      const sh = video.videoHeight;
      if (!sw || !sh || !crop) return;
      let face: { x0: number; y0: number; x1: number; y1: number } | undefined;
      if (points?.length && !lostFace) {
        // Landmarks are in framed pixels: map back through the current crop.
        // Accept normalised (0..1) or pixel coordinates.
        const normalised = points.every(([x, y]) => x <= 1.5 && y <= 1.5);
        const px = normalised ? OUT_W : 1;
        const py = normalised ? OUT_H : 1;
        const scale = crop.w / OUT_W;
        const xs = points.map(p => crop!.x + p[0] * px * scale);
        const ys = points.map(p => crop!.y + p[1] * py * scale);
        face = { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
        lastFaceAt = now();
      }
      if (!face) return;
      const next = targetCrop(sw, sh, face);
      if (locked) {
        if (!target || !bigMove(next, target)) return;
        locked = false;
      }
      if (!target || outsideDeadband(next, target)) target = next;
    },
    setGain(next) {
      gain = Math.min(2.5, Math.max(0.6, next));
    },
    stop() {
      stopped = true;
      if (typeof video.cancelVideoFrameCallback === "function") video.cancelVideoFrameCallback(handle);
      else cancelAnimationFrame(handle);
      stream.getTracks().forEach(track => track.stop());
      video.srcObject = null;
    },
  };
}
