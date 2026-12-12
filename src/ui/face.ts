export function faceGuide(code: number | null) {
  if (code === 0) return "good";
  return code !== null && [3, 4, 13, 14, 15, 16, 17].includes(code) ? "bad" : "warn";
}

// Live guide: a box and dots around the face the SDK actually found, coloured by the current check.
export function drawFace(canvas: HTMLCanvasElement, video: HTMLVideoElement, points: [number, number][] | undefined, code: number | null): void {
  const ctx = canvas?.getContext?.("2d");
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (!points?.length || code === 1) return;
  const w = video?.videoWidth || 640;
  const h = video?.videoHeight || 480;
  const sx = canvas.width / w;
  const sy = canvas.height / h;
  const xs = points.map(p => p[0] * sx);
  const ys = points.map(p => p[1] * sy);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const pad = (x1 - x0) * 0.15;
  const color = { good: "#22ff88", bad: "#ff5c5c", warn: "#ffb224" }[faceGuide(code)];
  ctx.strokeStyle = ctx.fillStyle = color;
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.roundRect?.(x0 - pad, y0 - pad * 1.6, x1 - x0 + 2 * pad, y1 - y0 + 2.4 * pad, 18);
  ctx.stroke();
  ctx.globalAlpha = 0.8;
  for (let i = 0; i < xs.length; i++) ctx.fillRect(xs[i] - 1.5, ys[i] - 1.5, 3, 3);
  ctx.globalAlpha = 1;
  // Line from the face centre to the target centre shows which way to move.
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, tx = canvas.width / 2, ty = canvas.height * 0.4;
  if (Math.hypot(cx - tx, cy - ty) > canvas.width * 0.06) {
    ctx.setLineDash([10, 8]);
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(tx, ty);
    ctx.stroke();
    ctx.setLineDash([]);
  }
}
