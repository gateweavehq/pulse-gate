import { useEffect, useState } from "react";
import { ArrowLeft, Check, Eye, EyeClosed, AudioLines, Smile, Volume2, VolumeX } from "lucide-react";
import { instructions } from "../liveness";
import { dimHint, type Snapshot } from "./controller";

const preference = "pulsegate.voiceMuted";
export function voiceMuted() {
  try { return localStorage.getItem(preference) === "1"; } catch { return false; }
}
export function saveVoiceMuted(muted: boolean) {
  try { localStorage.setItem(preference, muted ? "1" : "0"); } catch { /* session only */ }
}

export function speak(prompt: string, muted: boolean) {
  if (typeof speechSynthesis === "undefined" || typeof SpeechSynthesisUtterance === "undefined") return;
  speechSynthesis?.cancel?.();
  if (muted || !prompt || !speechSynthesis?.speak) return;
  const message = new SpeechSynthesisUtterance(prompt);
  message.lang = "en";
  speechSynthesis.speak(message);
}

function chime() {
  if (typeof AudioContext === "undefined") return;
  const audio = new AudioContext();
  const note = audio.createOscillator();
  const gain = audio.createGain();
  note.frequency.value = 740;
  gain.gain.setValueAtTime(0, audio.currentTime);
  gain.gain.linearRampToValueAtTime(.09, audio.currentTime + .01);
  gain.gain.exponentialRampToValueAtTime(.001, audio.currentTime + .18);
  note.connect(gain).connect(audio.destination);
  note.onended = () => void audio.close();
  note.start();
  note.stop(audio.currentTime + .2);
}

export function guidePrompt(s: Snapshot) {
  if (s.phase === "idle" && s.timedOut) return s.notice;
  if (s.phase !== "waiting" && s.phase !== "submitting" && s.phase !== "verified") return "";
  if (s.dim) return dimHint;
  if (s.completed.length === 3) return "Done";
  if (!s.challenge || s.phase !== "waiting") return "";
  if (s.challenge === "close-eyes") {
    if (s.openEyes) return "Open your eyes";
    return s.early ? "Keep them closed until the tone" : instructions["close-eyes"];
  }
  if (s.returning || !s.turnNow) return "Face forward";
  return s.challenge === "turn-left" ? "Turn left now" : "Turn right now";
}

export function Guide({ state: s, reduced }: { state: Snapshot; reduced: boolean }) {
  const [muted, setMuted] = useState(voiceMuted);
  const [flash, setFlash] = useState(false);
  const prompt = guidePrompt(s);
  const opening = s.phase === "waiting" && s.challenge === "close-eyes" && s.openEyes;
  const now = s.phase === "waiting" && !!s.challenge && (opening || (s.turnNow && !s.returning));
  useEffect(() => {
    if (now) {
      try { chime(); } catch { /* Speech and text remain available. */ }
    }
  }, [now]);
  const last = s.completed.at(-1);
  useEffect(() => {
    speak(prompt, muted);
    return () => globalThis.speechSynthesis?.cancel?.();
  }, [prompt, muted]);
  useEffect(() => {
    if (!last) { setFlash(false); return; }
    setFlash(true);
    const timer = setTimeout(() => setFlash(false), 650);
    return () => clearTimeout(timer);
  }, [last]);

  const active = s.phase === "waiting";
  const success = flash && (active || s.phase === "verified" || s.phase === "submitting");
  const closing = s.challenge === "close-eyes" && !opening;
  const showCue = active && !s.dim && s.challenge;
  return <>
    {(active || s.phase === "consent") && <div className="guide">
      {s.virtual && s.stream && <strong role="alert" className="virtual-warning">Virtual camera allowed (debug)</strong>}
      <button type="button" aria-label={muted ? "Unmute voice" : "Mute voice"} onClick={() => {
        saveVoiceMuted(!muted);
        setMuted(!muted);
      }}>{muted ? <VolumeX /> : <Volume2 />}{muted ? "Unmute" : "Mute"}</button>
      <span className="sr-only" aria-live="assertive">{now && "Now"}</span>
      {active && <div data-cue={now} role="status" aria-live="polite" aria-atomic="true">
        {s.countdown > 0 && <><b aria-hidden="true">{s.countdown}</b>Get ready</>}
        {showCue && <div aria-hidden="true" key={s.challenge} className={reduced || (!closing && !s.turnNow) ? "cue" : "cue animate-guide"}>
          {closing ? <div className="eye-cue">
            {!reduced && <Eye />}<EyeClosed /><AudioLines />
          </div> : opening ? <Eye /> : !s.turnNow ? <Smile /> : <div className="turn" data-right={(s.challenge === "turn-right") !== s.returning}>
            <ArrowLeft /><Smile />
          </div>}
        </div>}
        {s.dim || showCue ? prompt : !s.countdown && !success && (s.completed.length ? "Hold still" : "Look at the camera")}
      </div>}
    </div>}
    {success && <div className="step-success" data-next={!!showCue} aria-hidden="true"><Check /></div>}
  </>;
}
