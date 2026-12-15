// Start the context from Continue so its output clock is running before the
// first cue. A packet pairs its latest SDK capture (ms) with performance.now()
// at arrival. Translate output time by that offset, never by a React render.
export class Tone {
  private audio?: AudioContext;
  private offset = Infinity;

  observe(frameMs: number, arrival: number) {
    const gap = performance.timeOrigin + arrival - frameMs;
    if (Number.isFinite(gap)) this.offset = Math.min(this.offset, gap);
  }

  prepare() {
    this.offset = Infinity;
    if (typeof AudioContext === "undefined") return;
    try {
      this.audio = new AudioContext();
      if (this.audio.state === "suspended") void this.audio.resume().catch(() => {});
    } catch { /* Visual cue only. */ }
  }

  play(frameMs: number, arrival: number, debug = false) {
    const audio = this.audio;
    // Adding the minimum processing gap to the cue subtracts it from
    // the measured reaction. Keep any excess packet jitter conservative.
    const raw = Number.isFinite(this.offset) ? this.offset : 0;
    const offset = Math.max(0, Math.min(400, raw));
    const latency = (audio?.outputLatency ?? 0) * 1000;
    if (debug) {
      console.debug(offset, latency);
      if (offset !== raw) console.debug("SDK offset clamped");
    }
    const cue = frameMs + offset;
    if (!audio) return cue;
    if (audio.state === "suspended") return cue + performance.now() - arrival;
    try {
      const note = audio.createOscillator();
      const gain = audio.createGain();
      const start = audio.currentTime;
      note.frequency.value = 740;
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(.09, start + .01);
      gain.gain.exponentialRampToValueAtTime(.001, start + .18);
      note.connect(gain).connect(audio.destination);
      note.start(start);
      note.stop(start + .2);
      const output = audio.getOutputTimestamp?.();
      const audible = output?.performanceTime && output.contextTime !== undefined
        ? output.performanceTime + (start - output.contextTime) * 1000
        : performance.now() + latency;
      return cue + Math.max(0, audible - arrival);
    } catch {
      return cue + performance.now() - arrival;
    }
  }

  close() {
    void this.audio?.close?.();
    this.audio = undefined;
  }
}
