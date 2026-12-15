/**
 * Simulated signal source so the UI runs without camera/SDK/credits.
 * Emits ~72 bpm pulse waveform + ~14 breaths/min, locking after ~3 s.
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
      const beat = Math.sin(t * 2 * Math.PI * 1.2); // 72 bpm = 1.2 Hz
      const waveform = Math.sign(beat) * Math.pow(Math.abs(beat), 3);
      onSample({
        freshPulse: locked,
        pulseBpm: locked ? 72 + Math.round(Math.sin(t / 5) * 2) : null,
        breathRate: locked ? 14 : null,
        waveform,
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
