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
    // Face landmarks drive the camera guide and both challenges.
    requestedMetrics: [MetricType.PULSE_RATE, MetricType.FACE_LANDMARKS,
      ...(supportsBlinking ? [MetricType.BLINKING] : [])],
  });
  let stopped = false;
  const stopProcessing = () => {
    if (stopped) return;
    stopped = true;
    sdk.destroy();
  };
  let released = false;
  let lastMesh = -Infinity;
  let stream: MediaStream | undefined;
  let frame: AutoFrame | undefined;
  let tuner: ReturnType<typeof createTuner> | undefined;
  let camera = "default";
  let applied: MediaTrackConstraints = {};
  // Timestamp (microseconds) of the newest pulse measurement already counted.
  let lastPulseTs = 0;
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
    holdCrop(held) { frame?.holdCrop(held); },
    async start(onSample, onError, onStream, allowVirtualCamera) {
      if (stopped) return;
      const sample: SignalSample = {
        freshPulse: false, pulseBpm: null, validation: "pending", ts: 0,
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
            sample.note = `live presence signal found: saved settings for this camera (gain ${tuner.tuning.gain}, min fps ${tuner.tuning.minFps || "any"})`;
          }
          // A packet can span a whole closure. Publish each capture once,
          // while crediting the pulse and attention samples only on the last.
          const series = metrics.face?.landmarks ?? [];
          if (series.length) sample.landmarkPacketEnd = Number(series.at(-1).timestamp?.toString());
          for (const latest of series) {
            if (stopped) return;
            const stamp = Number(latest.timestamp?.toString());
            if (!Number.isSafeInteger(stamp) || stamp <= lastMesh) continue;
            lastMesh = stamp;
            const points = (latest.value ?? [])
              .map((p: { x?: number | null; y?: number | null }) => [p?.x, p?.y])
              .filter((p: unknown[]): p is [number, number] => p.every(v => typeof v === "number" && Number.isFinite(v)));
            // Filtering is safe for framing but could shift mesh indices.
            sample.invalidMesh = points.length !== latest.value?.length;
            sample.landmarkTimestamp = stamp;
            sample.landmarks = points;
            frame?.update(sample.landmarks);
            if (latest !== series.at(-1)) publish();
          }
          sample.blinking = metrics.face?.blinking?.map((b: { detected: boolean; timestamp: number | { toString(): string } }) =>
            ({ detected: b.detected, timestamp: Number(b.timestamp?.toString()) }));
          publish(freshPulse);
          sample.blinking = undefined;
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
        stream.getTracks().forEach(track => { track.stop(); });
        return;
      }
      // Permission exposes device labels. Check the selected physical input
      // before creating a crop, publishing samples or opening preflight.
      const track = stream.getVideoTracks?.()[0];
      const devices = await navigator.mediaDevices.enumerateDevices?.();
      if (stopped) return;
      const id = track?.getSettings?.().deviceId;
      const selected = id ? devices?.find(d => d.kind === "videoinput" && d.deviceId === id) : undefined;
      const virtual = /\b(?:obs[ -]camera|manycam|snap camera|e2esoft vcam|vcam|unity video capture|virtual|fake|droidcam|xsplit)\b/i
        .test([track?.label, selected?.label].join(" ").replaceAll("_", " "));
      if (virtual && !allowVirtualCamera) return onError("virtual-camera");
      // The SDK and the preview see the auto-framed crop when the browser supports it.
      frame = typeof createAutoFrame === "function" ? createAutoFrame(stream) : undefined;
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
      sample.frameHeight = frame ? 480 : track?.getSettings?.().height;
      onStream?.(measured, virtual);
      if (stopped) return;
      // biome-ignore lint/correctness/useHookAtTopLevel: SmartSpectra SDK method, independent of React.
      sdk.useMediaStream(measured);
      if (stopped) return;
      await sdk.start();
    },
    stopProcessing,
    stop() {
      if (released) return;
      released = true;
      frame?.stop();
      stream?.getTracks().forEach(track => { track.stop(); });
      stopProcessing();
    },
  };
};
