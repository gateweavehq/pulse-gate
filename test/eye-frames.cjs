// Image-space mesh with different open apertures for the two eyes.
function mesh(left = 1, right = left, x = .5) {
  const points = Array(468).fill([640 * x, 220]);
  function eye(indices, center, gap) {
    const positions = [[-24, 0], [-8, -gap], [8, -gap], [24, 0], [8, gap], [-8, gap]];
    indices.forEach((index, i) => {
      const [dx, dy] = positions[i];
      points[index] = [640 * x + center + dx, 200 + dy];
    });
  }
  eye([33, 160, 158, 133, 153, 144], -55, 8 * left);
  eye([362, 385, 387, 263, 373, 380], 55, 6 * right);
  return points;
}

function countdown(t, emit, sample) {
  const start = sample.landmarkTimestamp ?? Date.now() * 1000;
  for (let i = 0; i < 10; i++) {
    emit({ fps: 30, ...sample, landmarkTimestamp: start + i * 33000, frameWidth: 640, landmarks: mesh() });
    t.mock.timers.tick(33);
  }
  t.mock.timers.tick(2670);
}

// Drive actual preview callbacks without relying on requested track settings.
function preview(ui, fps = 30, video = { play: async () => {} }) {
  let tick;
  const start = performance.now();
  ui.attachPreview(Object.assign(video, {
    requestVideoFrameCallback(callback) { tick = callback; return 1; },
    cancelVideoFrameCallback() {},
  }), ui.snapshot().stream);
  for (let i = 0; i <= fps; i++) tick(start + 1005 * i / fps, { mediaTime: i / fps });
}
module.exports = { mesh, countdown, preview };
