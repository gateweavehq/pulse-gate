import type { RealSignal, SignalSample } from "./types";

// These entry points are browser-safe. The package root imports native FFI.
const { SmartSpectraSDK, MetricType, ValidationCode } = require("@smartspectra/node-sdk/renderer");
const { decodeMetrics } = require("@smartspectra/node-sdk/messages");

window.createRealSignal = (): RealSignal => {
  const sdk = new SmartSpectraSDK({
    enableTelemetry: false,
    requestedMetrics: [MetricType.PULSE_RATE, MetricType.BREATHING_RATE],
  });
  let stopped = false;
  let stream: MediaStream | undefined;
  return {
    async start(onSample, onError) {
      const sample: SignalSample = {
        pulseBpm: null, breathRate: null, waveform: 0, validation: "pending", ts: 0,
      };
      const publish = () => {
        if (!stopped) onSample({ ...sample, ts: Date.now() });
      };
      sdk.on("error", onError);
      sdk.on("validationStatus", (code: number) => {
        const name = Object.keys(ValidationCode).find(k => ValidationCode[k] === code);
        sample.validation = name ? `${name} (${code})` : String(code);
        publish();
      });
      sdk.on("metrics", (bytes: Uint8Array) => {
        try {
          const metrics = decodeMetrics(bytes);
          sample.pulseBpm = metrics.cardio?.pulseRate?.at(-1)?.value ?? sample.pulseBpm;
          sample.breathRate = metrics.breathing?.rate?.at(-1)?.value ?? sample.breathRate;
          publish();
        } catch {
          onError();
        }
      });
      // Own the tracks so a permission prompt that outlives the check cannot
      // start a late session. useMediaStream is the SDK's host-stream API.
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: {
        facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 },
      } });
      if (stopped) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      sdk.useMediaStream(stream);
      await sdk.start();
    },
    stop() {
      stopped = true;
      stream?.getTracks().forEach(track => track.stop());
      sdk.destroy(); // Cancels pending start, stops cloned tracks and retires the native session.
    },
  };
};
