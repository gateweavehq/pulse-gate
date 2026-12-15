import { median } from "./liveness";
import type { SignalSample } from "./types";

// Conservative heuristics to tune with consented real recordings.
const thresholds = {
  minSpan: 12,
  contrastFloor: 60,
  frames: 10,
  strongEdge: 0.72,
  supportingEdge: 0.45,
  noisy: 0.12,
  closedFraction: 0.6,
};

export function bridgePatch(sample: Partial<SignalSample>, width: number, height: number) {
  const points = sample.landmarks;
  const a = points?.[133],
    b = points?.[362];
  if (!points || !a || !b || sample.invalidMesh) return;
  const normalized = points.every(([x, y]) => x <= 1.5 && y <= 1.5);
  const sx = width / (normalized ? 1 : (sample.frameWidth ?? width));
  const sy = height / (normalized ? 1 : (sample.frameHeight ?? height));
  const span = Math.abs(b[0] - a[0]) * sx;
  const cx = ((a[0] + b[0]) * sx) / 2,
    cy = ((a[1] + b[1]) * sy) / 2;
  // Leave a margin at both corners and include the bridge just above them.
  const x = Math.round(cx - span * 0.4),
    y = Math.round(cy - span * 0.55);
  const w = Math.round(span * 0.8),
    h = Math.round(span * 0.7);
  if (span >= thresholds.minSpan && x >= 0 && y >= 0 && x + w <= width && y + h <= height)
    return { x, y, w, h };
}

// Take the strongest coherent row gradient. Averaging across each row first
// suppresses vertical edges and texture. The floor rejects faint shading.
export function edgeEnergy(
  data: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  channels = 4,
  stride = width,
) {
  let low = 255,
    high = 0,
    previous = 0,
    peak = 0;
  for (let y = 0; y < height; y++) {
    let sum = 0;
    for (let x = 0; x < width; x++) {
      const i = (y * stride + x) * channels;
      const gray = (77 * data[i] + 150 * data[i + 1] + 29 * data[i + 2]) / 256;
      low = Math.min(low, gray);
      high = Math.max(high, gray);
      sum += gray;
    }
    const row = sum / width;
    if (y) peak = Math.max(peak, Math.abs(row - previous));
    previous = row;
  }
  return peak / Math.max(thresholds.contrastFloor, high - low);
}

class Baseline {
  private values: number[] = [];
  private center = 0;

  closed(value: number) {
    return value < thresholds.closedFraction * this.center;
  }

  add(value: number) {
    this.values.push(value);
    this.center = median(this.values);
  }

  variation() {
    if (!this.center || this.values.length < thresholds.frames) return 0;
    return median(this.values.map((value) => Math.abs(value - this.center))) / this.center;
  }
}

export class GlassesWindow {
  private left = new Baseline();
  private right = new Baseline();
  private edges = 0;
  private total = 0;

  observe(pair: [number, number], edge?: number) {
    // Keep both baselines on the same open frames, even during a partial blink.
    if (!this.left.closed(pair[0]) && !this.right.closed(pair[1])) {
      this.left.add(pair[0]);
      this.right.add(pair[1]);
    }
    if (edge !== undefined) {
      this.edges++;
      this.total += edge;
    }
  }

  scores() {
    const edge = this.total / (this.edges || 1);
    const left = this.left.variation();
    const right = this.right.variation();
    const likelyGlasses =
      this.edges >= thresholds.frames &&
      (edge >= thresholds.strongEdge ||
        (edge >= thresholds.supportingEdge && Math.min(left, right) >= thresholds.noisy));
    return { edge, left, right, likelyGlasses };
  }

  private context?: OffscreenCanvasRenderingContext2D | null;
  previewEdge(video: HTMLVideoElement, sample: SignalSample) {
    const patch = bridgePatch(sample, video.videoWidth, video.videoHeight);
    if (!patch || video.readyState < 2) return;
    try {
      const { x, y, w, h } = patch;
      if (this.context === undefined) {
        this.context = new OffscreenCanvas(w, h).getContext("2d", { willReadFrequently: true });
      }
      const ctx = this.context;
      if (!ctx) return;
      if (ctx.canvas.width < w) ctx.canvas.width = w;
      if (ctx.canvas.height < h) ctx.canvas.height = h;
      ctx.drawImage(video, x, y, w, h, 0, 0, w, h);
      return edgeEnergy(ctx.getImageData(0, 0, w, h).data, w, h);
    } catch {
      this.context = null;
      // Missing canvas support or a lost preview must never interrupt a check.
      return;
    }
  }
}
