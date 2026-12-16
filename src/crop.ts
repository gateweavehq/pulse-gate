export interface Crop { x: number; y: number; w: number }

export const OUT_W = 640;
export const OUT_H = 480;
export const TARGET_FACE_WIDTH = 0.14;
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

/** Draw the part of the crop that lies inside the camera image; fill the rest with the chosen background. */
export function drawCrop(ctx: CanvasRenderingContext2D, video: HTMLVideoElement, c: Crop, srcW: number, srcH: number, background = "#000"): void {
  const h = c.w * ASPECT;
  const sx = Math.max(0, c.x), sy = Math.max(0, c.y);
  const ex = Math.min(srcW, c.x + c.w), ey = Math.min(srcH, c.y + h);
  ctx.fillStyle = background;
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

export function outsideDeadband(next: Crop, target: Crop): boolean {
  return Math.abs(next.x - target.x) > DEADBAND * target.w || Math.abs(next.y - target.y) > DEADBAND * target.w
    || Math.abs(next.w - target.w) > DEADBAND * target.w;
}

/** MediaPipe supplies a bounding box in raw camera pixels. */
export function boxCrop(srcW: number, srcH: number, box: {
  originX: number; originY: number; width: number; height: number;
}): Crop {
  const cx = box.originX + box.width / 2;
  const cy = box.originY + box.height / 2;
  const full = Math.min(srcW, srcH / ASPECT);
  const w = Math.max(full * 0.4, box.width / TARGET_FACE_WIDTH);
  if (w <= full) {
    return clampCrop({ x: cx - w / 2, y: cy - FACE_Y * w * ASPECT, w }, srcW, srcH);
  }
  if (w < srcW) {
    // Wide camera: crop horizontally at the target scale and pad vertically.
    const h = w * ASPECT;
    return {
      w,
      x: Math.max(0, Math.min(srcW - w, cx - w / 2)),
      y: Math.max(srcH - h, Math.min(0, cy - h / 2)),
    };
  }
  // Keep the entire source visible, centring on the face as far as the padding allows.
  const width = Math.max(w, srcH / ASPECT);
  const height = width * ASPECT;
  return {
    w: width,
    x: Math.max(srcW - width, Math.min(0, cx - width / 2)),
    y: Math.max(srcH - height, Math.min(0, cy - height / 2)),
  };
}
