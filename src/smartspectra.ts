import type { RealSignal, SignalSample } from "./types";
import { type AutoFrame, createAutoFrame } from "./autoframe";
import { createTuner, loadTuning, saveTuning } from "./adaptive";

// These entry points are browser-safe. The package root imports native FFI.
const { SmartSpectraSDK, MetricType, ValidationCode, ProcessingStatus } = require("@smartspectra/node-sdk/renderer");

const nameOf = (table: Record<string, number> | undefined, code: number) =>
  table ? Object.keys(table).find(k => table[k] === code) : undefined;
const { decodeMetrics } = require("@smartspectra/node-sdk/messages");

window.createRealSignal = (): RealSignal => {
  const supportsBlinking = typeof MetricType.BLINKING === "number";
  const sdk = new SmartSpectraSDK({
    enableTelemetry: false,
    // Pulse is measured from the face. Breathing needs the chest in view and is
    // not needed to tell a live person is present, so it is not requested.
    // Face landmarks drive the live guide around the face in the debug view.
    requestedMetrics: [MetricType.PULSE_RATE, MetricType.FACE_LANDMARKS,
      ...(typeof MetricType.ARTERIAL_PRESSURE_TRACE === "number" ? [MetricType.ARTERIAL_PRESSURE_TRACE] : []),
      ...(supportsBlinking ? [MetricType.BLINKING] : [])],
  });
  let stopped = false;
  let stream: MediaStream | undefined;
  let frame: AutoFrame | undefined;
  let tuner: ReturnType<typeof createTuner> | undefined;
  let camera = "default";
  let applied: MediaTrackConstraints = {};
  // Timestamp (microseconds) of the newest pulse measurement already counted.
  let lastPulseTs = 0;
  let lastTraceTs = 0;
  let constraints = Promise.resolve();
  let physical: MediaStreamTrack | undefined;
  let notify = (_note: string) => {};
  // Serialize updates so each request includes the last set accepted by the camera.
  const constrain = (change: MediaTrackConstraints, success?: string, failure?: string) => {
    constraints = constraints.then(async () => {
      if (stopped || !physical?.applyConstraints) return;
      if ((change.frameRate && applied.frameRate) || (change.advanced && applied.advanced)) return;
      const merged = { ...applied, ...change };
      try {
        await physical.applyConstraints(merged);
        if (stopped) return;
        applied = merged;
        if (success) notify(success);
      } catch {
        if (!stopped && failure) notify(failure);
      }
    });
  };
  const lockCamera = () => {
    if (applied.advanced || !physical?.getCapabilities) return;
    const caps = physical.getCapabilities() as Record<string, unknown>;
    const advanced: Record<string, string>[] = [];
    for (const key of ["exposureMode", "whiteBalanceMode"]) {
      const modes = caps[key];
      if (Array.isArray(modes) && modes.includes("manual")) advanced.push({ [key]: "manual" });
    }
    if (advanced.length) constrain({ advanced }, `camera locked: ${advanced.map(a => Object.keys(a)[0]).join(", ")}`);
  };
  return {
    supportsBlinking,
    holdCrop(held) { frame?.holdCrop(held); },
    async start(onSample, onError, onStream) {
      if (stopped) return;
      const sample: SignalSample = {
        freshPulse: false, pulseBpm: null, breathRate: null, waveform: 0, validation: "pending", ts: 0,
      };
      const publish = (freshPulse = false) => {
        if (!stopped) onSample({ ...sample, freshPulse, ts: Date.now() });
      };
      notify = note => {
        sample.note = note;
        publish();
      };
      sdk.on("error", (code: unknown, message: unknown) => {
        onError(`${code ?? ""} ${typeof message === "string" ? message : ""}`.trim());
      });
      sdk.on("validationStatus", (code: number) => {
        const name = nameOf(ValidationCode, code);
        sample.validation = name ? `${name} (${code})` : String(code);
        sample.validationCode = code;
        tuner?.observe(code);
        if (stopped) return;
        frame?.setCode(code);
        if (code === 0) lockCamera();
        if (code === ValidationCode?.kNoFaceFound) sample.landmarks = undefined;

        publish();
      });
      sdk.on("processingStatus", (status: number) => {
        sample.status = nameOf(ProcessingStatus, status) ?? String(status);
        publish();
      });
      sdk.on("metrics", (bytes: Uint8Array) => {
        try {
          const metrics = decodeMetrics(bytes);
          // Keep every new point in a batched packet, independent of pulse lock.
          sample.trace = [];
          for (const point of metrics.cardio?.arterialPressureTrace ?? []) {
            const timestamp = Number(point.timestamp);
            if (timestamp > lastTraceTs && Number.isFinite(point.value)) {
              sample.trace.push(point.value);
              lastTraceTs = timestamp;
            }
          }
          const hadPulse = sample.pulseBpm !== null;
          const reading = metrics.cardio?.pulseRate?.at(-1);
          const pulse = reading?.value;
          // A measurement counts once: the same reading repeated in later packets is not fresh.
          const pulseTs = Number(reading?.timestamp?.toString?.() ?? reading?.timestamp ?? 0);
          const freshPulse = typeof pulse === "number" && Number.isFinite(pulse) && pulse > 0
            && Number.isFinite(pulseTs) && pulseTs > lastPulseTs;
          if (freshPulse) {
            lastPulseTs = pulseTs;
            sample.pulseBpm = pulse;
            sample.pulseStable = reading.stable;
          }
          if (!hadPulse && sample.pulseBpm !== null && tuner) {
            // Remember what worked for this camera; a frame-rate floor only if the camera accepted it.
            saveTuning(camera, { ...tuner.tuning, minFps: applied.frameRate ? tuner.tuning.minFps : 0 });
            sample.note = `pulse found: saved settings for this camera (gain ${tuner.tuning.gain}, min fps ${tuner.tuning.minFps || "any"})`;
          }
          sample.breathRate = metrics.breathing?.rate?.at(-1)?.value ?? sample.breathRate;
          const latest = metrics.face?.landmarks?.at(-1);
          if (latest) {
            const points = (latest.value ?? [])
              .map((p: { x?: number | null; y?: number | null }) => [p.x, p.y])
              .filter((p: unknown[]): p is [number, number] => p.every(v => typeof v === "number" && Number.isFinite(v)));
            sample.landmarks = points;
            frame?.update(sample.landmarks);
          }
          sample.blinking = metrics.face?.blinking?.map((b: { detected: boolean; timestamp: number | { toString(): string } }) =>
            ({ detected: b.detected, timestamp: Number(b.timestamp?.toString()) }));
          publish(freshPulse);
          sample.blinking = undefined;
          sample.trace = undefined;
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
      physical = track;
      camera = (track?.label || "default").replace(/[^\w .()-]/g, "").slice(0, 80);
      if (typeof createTuner === "function") {
        const applyTuning = (tuning: { gain: number; minFps: number }, note: string) => {
          frame?.setGain(tuning.gain);
          sample.note = note;
          publish();
          if (!stopped && tuning.minFps && !applied.frameRate) {
            constrain({ frameRate: { min: tuning.minFps, ideal: 30 } }, undefined, "camera refused a 24 fps floor");
          }
        };
        const start = loadTuning(camera);
        tuner = createTuner(start, applyTuning);
        if (start.gain !== 1 || start.minFps) applyTuning(start, `starting with saved settings for this camera (gain ${start.gain}, min fps ${start.minFps || "any"})`);
      }
      if (stopped) return;
      const measured = frame?.stream ?? stream;
      sample.frameWidth = frame ? 640 : track?.getSettings?.().width;
      onStream?.(measured);
      if (stopped) return;
      sdk.useMediaStream(measured);
      if (stopped) return;
      await sdk.start();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      frame?.stop();
      stream?.getTracks().forEach(track => track.stop());
      sdk.destroy(); // Cancels pending start, stops cloned tracks and retires the native session.
    },
  };
};
