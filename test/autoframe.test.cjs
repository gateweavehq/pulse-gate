const assert = require("node:assert/strict");
const { test } = require("node:test");
const { targetCrop } = require("../dist/autoframe.js");

test("no face frames the whole 4:3 source", () => {
  assert.deepEqual(targetCrop(640, 480, undefined), { x: 0, y: 0, w: 640 });
});

test("a face high in the frame moves the crop up so the face sits in the upper third", () => {
  const crop = targetCrop(640, 480, { x0: 280, y0: 20, x1: 360, y1: 120 });
  const h = crop.w * 0.75;
  const faceY = (70 - crop.y) / h;
  assert.ok(crop.w < 640, "zooms in");
  assert.ok(faceY < 0.45, `face centre at ${faceY.toFixed(2)} of the crop height`);
  assert.ok(faceY > 0.25, "the face is pulled down from the top edge");
  assert.ok(crop.y >= -0.3 * h && crop.x >= -0.3 * crop.w, "overflow stays within 30%");
});

test("a face off to one side is centred horizontally when the source allows", () => {
  const crop = targetCrop(640, 480, { x0: 120, y0: 150, x1: 200, y1: 250 });
  const cx = (160 - crop.x) / crop.w;
  assert.ok(Math.abs(cx - 0.5) < 0.05, `face at ${cx.toFixed(2)} of the crop width`);
});

test("a close face never zooms past the full frame and a tiny face is capped at 40%", () => {
  assert.equal(targetCrop(640, 480, { x0: 0, y0: 0, x1: 600, y1: 470 }).w, 640);
  assert.equal(targetCrop(640, 480, { x0: 310, y0: 200, x1: 312, y1: 203 }).w, 256);
});

test("a face touching the top edge of the camera is still centred thanks to the overflow", () => {
  const crop = targetCrop(640, 480, { x0: 270, y0: 0, x1: 370, y1: 90 });
  const faceY = (45 - crop.y) / (crop.w * 0.75);
  assert.ok(crop.y < 0, "crop extends above the camera image");
  assert.ok(Math.abs(faceY - 0.33) < 0.05, `face centre at ${faceY.toFixed(2)}`);
});

test("draw loop eases to full frame after 1.5 seconds without landmark packets", t => {
  const { createAutoFrame, stepCrop } = require("../dist/autoframe.js");
  let draw, width, now = 0;
  const video = { videoWidth: 640, videoHeight: 480, play: async () => {},
    requestVideoFrameCallback(fn) { draw = fn; return 1; }, cancelVideoFrameCallback() {} };
  const ctx = { fillRect() {}, drawImage(_video, _x, _y, w) { width = w; } };
  const canvas = { getContext: () => ctx, captureStream: () => ({ getTracks: () => [] }) };
  global.document = { createElement: name => name === "video" ? video : canvas };
  t.after(() => delete global.document);
  const frame = createAutoFrame({}, () => now);
  frame.update([[300, 210], [340, 255]]);
  draw();
  frame.setCode(0);
  const zoomed = width;
  assert.ok(zoomed < 640);
  frame.holdCrop(true);
  frame.setCode(3);
  frame.update([[90, 210], [130, 255]]);
  for (let i = 0; i < 30; i++) draw();
  assert.equal(width, zoomed, "a turn keeps the measured crop fixed");
  frame.setCode(0);
  frame.holdCrop(false);
  frame.setCode(1);
  now = 1499;
  draw();
  assert.equal(width, zoomed);
  now = 1500;
  draw();
  const expected = stepCrop({ x: 0, y: 0, w: zoomed }, { x: 0, y: 0, w: 640 });
  assert.equal(width, expected.w);
  assert.ok(width > zoomed && width < 640);
  frame.setCode(0); // Validation alone cannot establish a fresh face location.
  for (let i = 0; i < 150; i++) draw();
  assert.ok(width > 639);
  frame.stop();
});

test("browser boxes use source pixels for centring, zoom limits, overflow and deadband", () => {
  const { boxCrop, outsideDeadband } = require("../dist/crop.js");
  const box = (originX, originY, width) => boxCrop(640, 480, { originX, originY, width, height: 90 });
  const crop = box(115, 90, 77);
  assert.equal(crop.x + crop.w / 2, 153.5);
  assert.equal(crop.y + 0.33 * crop.w * 0.75, 135);
  assert.equal(crop.w, 550);
  assert.equal(box(200, 100, 10).w, 256);
  assert.equal(box(0, 0, 154).w, 1100);
  assert.equal(box(0, 0, 77).x, -0.3 * crop.w);
  assert.equal(outsideDeadband(box(142.5, 90, 77), crop), false);
  assert.equal(outsideDeadband(box(143.5, 90, 77), crop), true);
});

test("browser zooms out around a large face and pads the whole source in gray", () => {
  const { boxCrop, drawCrop } = require("../dist/crop.js");
  const crop = boxCrop(640, 480, { originX: 160, originY: 80, width: 256, height: 256 });
  assert.equal(256 / crop.w, 0.14);
  const ctx = {
    fillRect(...rect) {
      assert.equal(this.fillStyle, "#808080");
      assert.deepEqual(rect, [0, 0, 640, 480]);
    },
    drawImage(video, ...rect) {
      assert.deepEqual(rect.map(n => Math.round(n * 10) / 10), [0, 0, 640, 480, 219.2, 167.2, 224, 168]);
    },
  };
  drawCrop(ctx, {}, crop, 640, 480, "#808080");
});

test("browser caps zoom at the target on a wide camera and fits a tall source when zooming out", () => {
  const { boxCrop } = require("../dist/crop.js");
  const wide = boxCrop(1280, 720, { originX: 563, originY: 230, width: 154, height: 260 });
  assert.equal(154 / wide.w, 0.14);
  const tall = boxCrop(480, 800, { originX: 0, originY: 0, width: 150, height: 170 });
  assert.ok(tall.x <= 0 && tall.y <= 0);
  assert.ok(tall.x + tall.w >= 480 && tall.y + tall.w * 0.75 >= 800);
});
