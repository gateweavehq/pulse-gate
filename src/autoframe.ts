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

interface Crop { x: number; y: number; w: number }

const OUT_W = 640;
const OUT_H = 480;
const ASPECT = OUT_H / OUT_W;
// The face box takes about this share of the crop width: head, shoulders and upper chest.
const FACE_SHARE = 1 / 4.2;
// Face centre sits this far down the crop, leaving room for the chest below.
const FACE_Y = 0.33;
// The crop may extend past the camera image by this share of its size (filled black), so a
// face at the very edge of the camera image can still be centred.
const OVERFLOW = 0.3;
// Fraction of the remaining distance covered per frame (about one second to settle).
const EASE = 0.05;
// Changes smaller than this share of the crop width are ignored.
const DEADBAND = 0.05;
const POSITION_CODES = new Set([3, 4, 7, 13, 14, 15, 16]);

/** Pure crop math, exported for tests. Source size in pixels, face box in source pixels. */
export function targetCrop(
  srcW: number, srcH: number,
  face: { x0: number; y0: number; x1: number; y1: number } | undefined,
): Crop {
  const full = Math.min(srcW, srcH / ASPECT);
  if (!face) return clampCrop({ x: (srcW - full) / 2, y: (srcH - full * ASPECT) / 2, w: full }, srcW, srcH);
  const faceW = Math.max(1, face.x1 - face.x0);
  const w = Math.min(full, Math.max(full * 0.4, faceW / FACE_SHARE));
  const cx = (face.x0 + face.x1) / 2;
  const cy = (face.y0 + face.y1) / 2;
  return clampCrop({ x: cx - w / 2, y: cy - FACE_Y * w * ASPECT, w }, srcW, srcH);
}

function clampCrop(c: Crop, srcW: number, srcH: number): Crop {
  const w = Math.min(c.w, srcW, srcH / ASPECT);
  const h = w * ASPECT;
  const ox = OVERFLOW * w;
  const oy = OVERFLOW * h;
  return { w, x: Math.min(Math.max(-ox, c.x), srcW - w + ox), y: Math.min(Math.max(-oy, c.y), srcH - h + oy) };
}

/** Draw the part of the crop that lies inside the camera image; the rest stays black. */
function drawCrop(ctx: CanvasRenderingContext2D, video: HTMLVideoElement, c: Crop, srcW: number, srcH: number): void {
  const h = c.w * ASPECT;
  const sx = Math.max(0, c.x), sy = Math.max(0, c.y);
  const ex = Math.min(srcW, c.x + c.w), ey = Math.min(srcH, c.y + h);
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, OUT_W, OUT_H);
  if (ex <= sx || ey <= sy) return;
  const k = OUT_W / c.w;
  ctx.drawImage(video, sx, sy, ex - sx, ey - sy, (sx - c.x) * k, (sy - c.y) * k, (ex - sx) * k, (ey - sy) * k);
}

export function stepCrop(crop: Crop, target: Crop): Crop {
  const far = Math.abs(target.w - crop.w) / crop.w > 0.25 || Math.abs(target.x - crop.x) / crop.w > 0.25
    || Math.abs(target.y - crop.y) / crop.w > 0.25;
  const ease = far ? EASE * 3 : EASE;
  return {
    x: crop.x + (target.x - crop.x) * ease,
    y: crop.y + (target.y - crop.y) * ease,
    w: crop.w + (target.w - crop.w) * ease,
  };
}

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
      if (!target || Math.abs(next.x - target.x) > DEADBAND * target.w || Math.abs(next.y - target.y) > DEADBAND * target.w
        || Math.abs(next.w - target.w) > DEADBAND * target.w) target = next;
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
