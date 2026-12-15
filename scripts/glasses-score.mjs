// After npm run build, install the offline tools once (see summary.md).
// Columns: second, usable frames, mean edge, left CV, right CV, likely (0/1).
import { spawn } from "node:child_process";
import { closeSync, fstatSync, openSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
async function score(file) {
  if (process.argv.length !== 3 || !statSync(file).isFile()) throw Error();
  const { bridgePatch, edgeEnergy, GlassesWindow } = require("../dist/glasses");
  const { eyeRatios } = require("../dist/liveness");
  const root = dirname(require.resolve("@vladmandic/human"));
  const models = pathToFileURL(join(root, "../models/")).href;
  // TensorFlow loads bundled weights through fetch. Only allow local model files.
  globalThis.fetch = async (url) => {
    const local = new URL(url);
    if (!local.href.startsWith(models)) throw Error();
    return new Response(readFileSync(local));
  };
  require("@tensorflow/tfjs");
  const { Human } = require(join(root, "human.node-wasm.js"));
  const off = { enabled: false };
  const human = new Human({
    backend: "wasm",
    modelBasePath: models,
    cacheSensitivity: 0,
    filter: off,
    body: off,
    hand: off,
    gesture: off,
    face: { iris: off, emotion: off, description: off, detector: { skipFrames: 0 }, mesh: { skipFrames: 0 } },
  });
  await human.tf.setBackend("wasm");
  const width = 640,
    height = 480,
    fps = 15;
  const fd = openSync(file, "r");
  let decoder;
  try {
    if (!fstatSync(fd).isFile()) throw Error();
    decoder = spawn(
      require("@ffmpeg-installer/ffmpeg").path,
      [
        "-protocol_whitelist",
        "pipe",
        "-format_whitelist",
        "mov,matroska,webm,avi",
        "-i",
        "pipe:0",
        "-vf",
        `fps=${fps},scale=640:480:force_original_aspect_ratio=decrease,pad=640:480:(ow-iw)/2:(oh-ih)/2`,
        "-pix_fmt",
        "rgb24",
        "-f",
        "rawvideo",
        "pipe:1",
      ],
      { stdio: [fd, "pipe", "ignore"] },
    );
  } finally {
    closeSync(fd);
  }
  const done = new Promise((resolve) => {
    decoder.on("error", () => resolve(false));
    decoder.on("close", (code) => resolve(code === 0));
  });
  let window = new GlassesWindow(),
    frames = 0,
    usable = 0;
  function print() {
    const { edge, left, right, likelyGlasses } = window.scores();
    console.log(
      Math.floor((frames - 1) / fps),
      usable,
      edge.toFixed(4),
      left.toFixed(4),
      right.toFixed(4),
      Number(likelyGlasses),
    );
    window = new GlassesWindow();
    usable = 0;
  }
  const rgb = new Uint8Array(width * height * 3);
  let filled = 0;
  try {
    for await (const chunk of decoder.stdout) {
      for (let offset = 0; offset < chunk.length; ) {
        const n = Math.min(chunk.length - offset, rgb.length - filled);
        rgb.set(chunk.subarray(offset, offset + n), filled);
        filled += n;
        offset += n;
        if (filled !== rgb.length) continue;
        filled = 0;
        const input = human.tf.tensor3d(rgb, [height, width, 3], "int32");
        const result = await human.detect(input).finally(() => input.dispose());
        if (result.error) throw Error();
        const landmarks = result.face[0]?.mesh?.map(([x, y]) => [x, y]);
        const sample = { landmarks, frameWidth: width, frameHeight: height };
        const pair = eyeRatios(sample);
        const patch = bridgePatch(sample, width, height);
        if (pair && patch) {
          const { x, y, w, h } = patch;
          const start = (y * width + x) * 3;
          window.observe(pair, edgeEnergy(rgb.subarray(start), w, h, 3, width));
          usable++;
        }
        if (++frames % fps === 0) print();
      }
    }
    if (!(await done) || !frames || filled) throw Error();
    if (frames % fps) print();
  } finally {
    decoder.kill();
  }
}

score(process.argv[2]).catch(() => {
  process.exitCode = 1;
});
