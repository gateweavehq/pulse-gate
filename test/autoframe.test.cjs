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
  assert.ok(crop.y >= 0 && crop.x >= 0 && crop.x + crop.w <= 640 && crop.y + h <= 480, "stays inside the source");
});

test("a face off to one side is centred horizontally when the source allows", () => {
  const crop = targetCrop(640, 480, { x0: 120, y0: 150, x1: 200, y1: 250 });
  const cx = (160 - crop.x) / crop.w;
  assert.ok(Math.abs(cx - 0.5) < 0.2, `face at ${cx.toFixed(2)} of the crop width`);
});

test("a close face never zooms past the full frame and a tiny face is capped at 40%", () => {
  assert.equal(targetCrop(640, 480, { x0: 0, y0: 0, x1: 600, y1: 470 }).w, 640);
  assert.equal(targetCrop(640, 480, { x0: 310, y0: 200, x1: 312, y1: 203 }).w, 256);
});
