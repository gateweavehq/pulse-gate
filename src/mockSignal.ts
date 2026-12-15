/**
 * Simulated signal source so the UI runs without camera/SDK/credits.
 */
export class MockSignal {
  private timer: ReturnType<typeof setInterval> | null = null;
  private startedAt = 0;

  start(onSample: (s: import("./types").SignalSample) => void): void {
    this.stop();
    this.startedAt = Date.now();
    this.timer = setInterval(() => {
      const t = (Date.now() - this.startedAt) / 1000;
      const locked = t > 3;
      onSample({
        freshPulse: locked,
        pulseBpm: locked ? 72 + Math.round(Math.sin(t / 5) * 2) : null,
        validationCode: locked ? 0 : null,
        validation: locked ? "kOk" : "kStabilizing",
        ts: Date.now(),
      });
    }, 1000 / 30);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
