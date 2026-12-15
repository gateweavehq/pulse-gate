import { useEffect, useState } from "react";
import { ArrowLeft, Check, Eye, EyeClosed, AudioLines, Smile, Volume2, VolumeX } from "lucide-react";
import { instructions } from "../liveness";
import { cameraHint, type Snapshot } from "./controller";

const intro = ["Watch the camera.", "When you hear the tone, do what the screen says."];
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

export function guidePrompt(s: Snapshot) {
  if (s.phase === "idle" && s.timedOut) return s.notice;
  if (s.phase !== "waiting" && s.phase !== "submitting" && s.phase !== "verified") return "";
  if (s.dim) return cameraHint(s.code);
  if (s.completed.length === 3) return "Done";
  if (s.countdown) return intro.join(" ");
  if (s.retryMessage) return s.retryMessage;
  if (!s.challenge || s.phase !== "waiting") return "";
  if (s.reason === "face_lost") return "Center your face in the frame";
  if (s.holding) return s.turned ? "Hold the turn" : "Hold still";
  if (s.challenge === "close-eyes") {
    if (s.openEyes) return "Open your eyes";
    return s.closing ? "Close your eyes" : instructions["close-eyes"];
  }
  if (s.returning) return "Face forward";
  if (s.turned) return "Hold until the next tone";
  if (!s.turnNow || s.challenge === "turn") return instructions.turn;
  return s.challenge === "turn-right" ? "Turn right" : "Turn left";
}

export function Guide({ state: s, reduced }: { state: Snapshot; reduced: boolean }) {
  const [muted, setMuted] = useState(voiceMuted);
  const [flash, setFlash] = useState(false);
  const prompt = guidePrompt(s);
  const opening = s.phase === "waiting" && s.challenge === "close-eyes" && s.openEyes;
  const now = s.phase === "waiting" && !s.dim && !!s.challenge &&
    (s.challenge === "close-eyes" ? s.closing || opening : s.turnNow && (!s.turned || s.returning));
  const voiced = !muted && typeof SpeechSynthesisUtterance !== "undefined" && !!globalThis.speechSynthesis?.speak;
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
  const closing = s.challenge === "close-eyes" && s.closing && !opening;
  const showCue = active && !s.dim && s.challenge;
  const turning = now && s.challenge !== "close-eyes" && !s.returning;
  const message = s.dim || showCue || s.retryMessage ? prompt :
    !s.countdown && !success && (s.completed.length ? "Hold still" : "Look at the camera");
  return <>
    {(active || s.phase === "consent") && <div className="guide">
      {s.virtual && s.stream && <strong role="alert" className="virtual-warning">Virtual camera allowed (debug)</strong>}
      <button type="button" aria-label={muted ? "Unmute voice" : "Mute voice"} onClick={() => {
        saveVoiceMuted(!muted);
        setMuted(!muted);
      }}>{muted ? <VolumeX /> : <Volume2 />}{muted ? "Unmute" : "Mute"}</button>
      <span className="sr-only" aria-live="assertive">{now && !voiced && prompt}</span>
      {active && <div data-cue={now} role="status" aria-live={now ? "off" : "polite"} aria-atomic="true">
        {s.countdown > 0 && <><b aria-hidden="true">{s.countdown}</b><span className="px-14 text-lg leading-tight">{intro[0]}<br />{intro[1]}</span></>}
        {showCue && <div aria-hidden="true" key={s.challenge} className={reduced || (!closing && !s.turnNow) ? "cue" : "cue animate-guide"}>
          {closing ? <div className="eye-cue">
            {!reduced && <Eye />}<EyeClosed /><AudioLines />
          </div> : s.challenge === "close-eyes" ? <Eye /> : !s.turnNow ? <Smile /> : <div className="turn" data-right={(s.challenge === "turn-right") !== s.returning}>
            <ArrowLeft /><Smile />
          </div>}
        </div>}
        {turning ? <span>Turn now · {s.challenge === "turn-right" ? "Right" : "Left"}</span> : message}
      </div>}
    </div>}
    {success && <div className="step-success" data-next={!!showCue} aria-hidden="true"><Check /></div>}
  </>;
}
