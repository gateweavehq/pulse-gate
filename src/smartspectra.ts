import type { SignalSample } from "./types";

/**
 * SmartSpectra integration stub.
 *
 * TODO (needs Yiğit's API key from physiology.presagetech.com):
 *   npm install @smartspectra/node-sdk   (Node >=20, Electron >=28)
 *   const { SmartSpectraSDK, MetricType, ValidationCode } =
 *     require("@smartspectra/node-sdk/renderer");
 *   const sdk = new SmartSpectraSDK({
 *     apiKey,                      // from env, main process only
 *     enableTelemetry: false,      // docs: telemetry ON by default — always off
 *     requestedMetrics: [pulse, breathing, face/blink bundle],
 *   });
 *   sdk.on("metrics", ...)          -> map to SignalSample
 *   sdk.on("validationStatus", ...) -> map to SignalSample.validation
 *
 * Credit model: 1 credit = 30 s measurement. Keep sessions <=30 s so one
 * approval costs 1 credit. Verify rounding on the dashboard after first runs.
 * Camera: >=25 fps, face + upper chest visible, front light.
 */
export class SmartSpectraSignal {
  constructor(private readonly apiKey: string) {}

  start(_onSample: (s: SignalSample) => void): void {
    if (!this.apiKey) throw new Error("SMARTSPECTRA_API_KEY not set");
    throw new Error("SmartSpectra integration not implemented yet — see TODO");
  }

  stop(): void {
    /* TODO: sdk.stop() */
  }
}
