import type { RealSignal, SignalSample } from "./types";
import { type AutoFrame, createAutoFrame } from "./autoframe";
import { createTuner, loadTuning, saveTuning } from "./adaptive";

// These entry points are browser-safe. The package root imports native FFI.
const { SmartSpectraSDK, MetricType, ValidationCode, ProcessingStatus } = require("@smartspectra/node-sdk/renderer");

const nameOf = (table: Record<string, number> | undefined, code: number) =>
  table ? Object.keys(table).find(k => table[k] === code) : undefined;
const { decodeMetrics } = require("@smartspectra/node-sdk/messages");

window.createRealSignal = (): RealSignal => {
  const sdk = new SmartSpectraSDK({
    enableTelemetry: false,
    // Pulse is measured from the face. Breathing needs the chest in view and is
    // not needed to tell a live person is present, so it is not requested.
    // Face landmarks drive the live guide around the face in the debug view.
    requestedMetrics: [MetricType.PULSE_RATE, MetricType.FACE_LANDMARKS],
  });
  let stopped = false;
  let stream: MediaStream | undefined;
  let frame: AutoFrame | undefined;
  let tuner: ReturnType<typeof createTuner> | undefined;
  let camera = "default";
  return {
    async start(onSample, onError, onStream) {
      const sample: SignalSample = {
        pulseBpm: null, breathRate: null, waveform: 0, validation: "pending", ts: 0,
      };
      const publish = () => {
        if (!stopped) onSample({ ...sample, ts: Date.now() });
      };
      sdk.on("error", (code: unknown, message: unknown) => {
        onError(`${code ?? ""} ${typeof message === "string" ? message : ""}`.trim());
      });
      sdk.on("validationStatus", (code: number) => {
        const name = nameOf(ValidationCode, code);
        sample.validation = name ? `${name} (${code})` : String(code);
        sample.validationCode = code;
        tuner?.observe(code);
        if (code === ValidationCode?.kNoFaceFound) sample.landmarks = undefined;
        frame?.update(sample.landmarks, code);
        publish();
      });
      sdk.on("processingStatus", (status: number) => {
        sample.status = nameOf(ProcessingStatus, status) ?? String(status);
        publish();
      });
      sdk.on("metrics", (bytes: Uint8Array) => {
        try {
          const metrics = decodeMetrics(bytes);
          const hadPulse = sample.pulseBpm !== null;
          sample.pulseBpm = metrics.cardio?.pulseRate?.at(-1)?.value ?? sample.pulseBpm;
          if (!hadPulse && sample.pulseBpm !== null && tuner) {
            saveTuning(camera, tuner.tuning); // Remember what worked for this camera.
            sample.note = `pulse found: saved settings for this camera (gain ${tuner.tuning.gain}, min fps ${tuner.tuning.minFps || "any"})`;
          }
          sample.breathRate = metrics.breathing?.rate?.at(-1)?.value ?? sample.breathRate;
          const latest = metrics.face?.landmarks?.at(-1);
          if (latest) {
            const points = (latest.value ?? [])
              .map((p: { x?: number | null; y?: number | null }) => [p.x, p.y])
              .filter((p: unknown[]): p is [number, number] => p.every(v => typeof v === "number" && Number.isFinite(v)));
            sample.landmarks = points.length ? points : undefined;
            frame?.update(sample.landmarks, sample.validationCode ?? null);
          }
          publish();
        } catch {
          onError();
        }
      });
      // Own the tracks so a permission prompt that outlives the check cannot
      // start a late session. useMediaStream is the SDK's host-stream API.
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: {
        facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 },
      } });
      if (stopped) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      // The SDK and the preview see the auto-framed crop when the browser supports it.
      frame = typeof createAutoFrame === "function" ? createAutoFrame(stream) : undefined;
      const track = stream.getVideoTracks?.()[0];
      camera = (track?.label || "default").replace(/[^\w .()-]/g, "").slice(0, 80);
      if (typeof createTuner === "function") {
        const applyTuning = (tuning: { gain: number; minFps: number }, note: string) => {
          frame?.setGain(tuning.gain);
          if (tuning.minFps) void track?.applyConstraints?.({ frameRate: { min: tuning.minFps, ideal: 30 } }).catch(() => {});
          sample.note = note;
          publish();
        };
        const start = loadTuning(camera);
        tuner = createTuner(start, applyTuning);
        if (start.gain !== 1 || start.minFps) applyTuning(start, `starting with saved settings for this camera (gain ${start.gain}, min fps ${start.minFps || "any"})`);
      }
      const measured = frame?.stream ?? stream;
      onStream?.(measured);
      sdk.useMediaStream(measured);
      await sdk.start();
    },
    stop() {
      stopped = true;
      frame?.stop();
      stream?.getTracks().forEach(track => track.stop());
      sdk.destroy(); // Cancels pending start, stops cloned tracks and retires the native session.
    },
  };
};
