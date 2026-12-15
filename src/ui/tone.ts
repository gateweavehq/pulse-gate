// Start the context from Continue so its output clock is running before the
// first cue. A packet pairs its latest SDK capture (ms) with performance.now()
// at arrival. Translate output time by that offset, never by a React render.
export class Tone {
  private audio?: AudioContext;

  prepare() {
    if (typeof AudioContext === "undefined") return;
    try {
      this.audio = new AudioContext();
      if (this.audio.state === "suspended") void this.audio.resume().catch(() => {});
    } catch { /* Visual cue only. */ }
  }

  play(frameMs: number, arrival: number) {
    const audio = this.audio;
    if (!audio) return frameMs;
    if (audio.state === "suspended") return frameMs + performance.now() - arrival;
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
        : performance.now() + (audio.outputLatency ?? 0) * 1000;
      return frameMs + Math.max(0, audible - arrival);
    } catch {
      return frameMs + performance.now() - arrival;
    }
  }

  close() {
    void this.audio?.close?.();
    this.audio = undefined;
  }
}
