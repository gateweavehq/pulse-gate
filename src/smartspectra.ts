import type { SignalSample } from "./types";

/**
 * SmartSpectra integration (renderer). Requires preload bridge:
 * webPreferences.preload = require.resolve("@smartspectra/node-sdk/preload")
 * and bindSmartSpectraIpc(window) in main. Telemetry always off.
 * Credit model: 1 credit = 30 s; keep sessions <=30 s.
 */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { SmartSpectraSDK } = require("@smartspectra/node-sdk/renderer");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { breathingMetrics, cardioMetrics, decodeMetrics } = require("@smartspectra/node-sdk");

export class SmartSpectraSignal {
  private sdk: unknown = null;
  constructor(private readonly apiKey: string) {}

  async start(onSample: (s: SignalSample) => void): Promise<void> {
    if (!this.apiKey) throw new Error("SMARTSPECTRA_API_KEY not set");
    const sdk = new SmartSpectraSDK({
      apiKey: this.apiKey,
      enableTelemetry: false,
      requestedMetrics: [...breathingMetrics, ...cardioMetrics],
    });
    this.sdk = sdk;
    sdk.on("validationStatus", (code: unknown) => {
      onSample({ pulseBpm: null, breathRate: null, waveform: 0, validation: String(code), ts: Date.now() });
    });
    sdk.on("metrics", (buf: Buffer) => {
      const m = decodeMetrics(buf) as Record<string, { value?: number } | undefined>;
      onSample({
        pulseBpm: m.pulseRate?.value ?? null,
        breathRate: m.breathingRate?.value ?? null,
        waveform: 0,
        validation: "kOk",
        ts: Date.now(),
      });
    });
    await sdk.start();
  }

  async stop(): Promise<void> {
    const sdk = this.sdk as { stop?: () => Promise<void> } | null;
    if (sdk?.stop) await sdk.stop();
    this.sdk = null;
  }
}
