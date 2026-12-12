import { useSyncExternalStore } from "react";
import { Activity, ChevronDown, CircleAlert, Play, SlidersHorizontal } from "lucide-react";
import { Button } from "../components/ui/button";
import { Alert, AlertDescription } from "../components/ui/alert";
import { Progress } from "../components/ui/progress";
import { Switch } from "../components/ui/switch";
import { Confirmation } from "./Confirmation";
import { StagingConfirmation, useStagingQueue } from "./StagingConfirmation";
import { instructions } from "../liveness";
import { Camera } from "./Camera";
import { Controller, request, running, type Snapshot } from "./controller";

function Diagnostics({ state: s }: { state: Snapshot }) {
  const rows = [
    ["Elapsed time", `${(s.elapsed / 1000).toFixed(1)} s`], ["Camera resolution", s.resolution],
    ["Measured frame rate", s.fps !== null && `${s.fps} fps`], ["SDK status", s.status], ["Validation code", s.code],
    ["Pulse", s.pulse !== null && `${Math.round(s.pulse)} bpm`], ["Breathing", s.breath !== null && `${s.breath.toFixed(1)} /min`],
    ["Challenge", s.challenge && instructions[s.challenge]], ["Steps completed", `${s.completed.length} of 2`],
    ...s.completed.map(({ action, duration }, i) => [`Step ${i + 1}`, `${instructions[action]} · ${(duration / 1000).toFixed(1)} s`]),
    ["Prompt appeared", s.challenge && `${(s.promptedAt / 1000).toFixed(1)} s${s.retry ? " (retry)" : ""}`],
    ["Last data", s.lastData !== null && `${(Math.max(0, s.elapsed - s.lastData) / 1000).toFixed(1)} s ago`],
  ];
  return <details><summary><SlidersHorizontal />Diagnostics<ChevronDown className="chevron" /></summary>
    <table aria-label="Measurement diagnostics"><tbody>{rows.map(([key, value]) => <tr key={String(key)}>
      <th scope="row">{key}</th><td>{value === 0 ? 0 : value || "—"}</td></tr>)}</tbody></table>
    <h3>Event log</h3><pre>{s.log.join("\n") || "No events yet."}</pre>
  </details>;
}

export function App({ controller, staging = false }: { controller: Controller; staging?: boolean }) {
  const s = useSyncExternalStore(controller.subscribe, controller.snapshot, controller.snapshot);
  const queue = useStagingQueue(staging, controller);
  const active = running(s);
  const status = s.phase === "waiting" ? "Measuring" : s.phase === "verified" ? "Pulse confirmed" :
    s.phase === "idle" ? "Awaiting check" : "Check ended";
  const verified = s.phase === "verified";
  const points = s.wave.map((v, i) => `${i * 480 / 159},${34 - 29 * v}`).join(" ");
  const seconds = Math.ceil(s.remaining / 1000);
  let mode = "Mock mode";
  if (verified && s.wasReal) mode = "Real measurement ended";
  else if (s.real) mode = s.starting ? "Starting real measurement" : "Real measurement";
  else if (s.wasReal && (s.phase === "approved" || s.phase === "rejected")) mode = "Real measurement ended";
  const platform = typeof navigator === "undefined" ? "" : navigator.platform || "";
  return <main className="presence-motion" data-phase={s.phase} data-platform={platform.startsWith("Win") ? "windows" : platform.startsWith("Mac") ? "mac" : undefined}>
    <header><div className="brand"><img src="logo-light.svg" alt="" width="24" height="24" /><h1>PulseGate</h1></div>
      <p>Agents propose. A live human approves.</p>
      <span className="mode">{staging && "Staging · "}{mode}{!s.real && s.unavailable && <small>Real measurement unavailable</small>}</span>
    </header>
    {staging ? <StagingConfirmation {...queue} verified={verified && s.remaining > 0} /> : <Confirmation part={request} phase={s.phase} simulated={!s.wasReal} answer={controller.answer} />}
    <section className="presence" aria-labelledby="presence-title">
      <div className="section-head"><h2 id="presence-title">Presence check</h2>
        <Button onClick={() => void controller.start()} disabled={active || verified || (staging && (!queue.proposal || queue.status !== "pending"))} className="start"><Play />Start check</Button></div>
      <div className="camera-option"><div><label id="camera-label" htmlFor="real">Use real camera measurement</label>
        <p id="camera-cost">Up to 45 seconds · uses one measurement credit</p></div>
        <Switch id="real" aria-labelledby="camera-label" aria-describedby="camera-cost" checked={s.real}
          disabled={!s.available || active || verified} onCheckedChange={value => controller.selectReal(value)} /></div>
      {s.error ? <Alert variant="destructive"><CircleAlert /><AlertDescription>{s.notice}</AlertDescription></Alert>
        : s.notice && <p role="status">{s.notice}</p>}
      {(active || verified) && <div className="challenge" role="status" aria-live="polite">
        {s.completed.map(({ action }, i) => <small key={i}>✓ {instructions[action]}</small>)}
        {s.challenge && <strong>{instructions[s.challenge]} · {s.completed.length + 1} of 2</strong>}
      </div>}
      {(active || verified) && <Camera state={s} controller={controller} />}
      <div className="instrument">
        <div className="instrument-head"><span><Activity />Pulse signal</span><span role="status">{status}</span></div>
        <div className="readout" aria-label="Pulse"><strong>{s.pulse === null ? "—" : Math.round(s.pulse)}</strong><span>bpm</span></div>
        {!(s.real || s.wasReal) && <svg className="trace" viewBox="0 0 480 68" preserveAspectRatio="none" aria-hidden="true">
          <defs><pattern id="grid" width="24" height="17" patternUnits="userSpaceOnUse"><path d="M0 17V0H24" /></pattern></defs>
          <rect width="480" height="68" fill="url(#grid)" />
          <polyline points={points} />
          {verified && <polyline points={points} className="verified-trace" />}
        </svg>}
        {(active || verified) && <div className="window-time"><span>{verified ? "Approval expires in" : "Time remaining"}</span><span>{seconds} s</span></div>}
        {active && <Progress aria-label="Measurement time remaining" value={s.remaining} max={s.budget} />}
      </div>
    </section>
    <Diagnostics state={s} />
  </main>;
}
