import { useSyncExternalStore } from "react";
import { Activity, ChevronDown, CircleAlert, Play, SlidersHorizontal } from "lucide-react";
import { Button } from "../components/ui/button";
import { Alert, AlertDescription } from "../components/ui/alert";
import { Progress } from "../components/ui/progress";
import { Switch } from "../components/ui/switch";
import { Confirmation } from "./Confirmation";
import { Camera } from "./Camera";
import { Controller, request, running, type Snapshot } from "./controller";

function Diagnostics({ state: s }: { state: Snapshot }) {
  const rows = [
    ["Elapsed time", `${(s.elapsed / 1000).toFixed(1)} s`], ["Camera resolution", s.resolution],
    ["Measured frame rate", s.fps !== null && `${s.fps} fps`], ["SDK status", s.status], ["Validation code", s.code],
    ["Pulse", s.pulse !== null && `${Math.round(s.pulse)} bpm`], ["Breathing", s.breath !== null && `${s.breath.toFixed(1)} /min`],
    ["Last data", s.lastData !== null && `${(Math.max(0, s.elapsed - s.lastData) / 1000).toFixed(1)} s ago`],
  ];
  return <details><summary><SlidersHorizontal />Diagnostics<ChevronDown className="chevron" /></summary>
    <table aria-label="Measurement diagnostics"><tbody>{rows.map(([key, value]) => <tr key={String(key)}>
      <th scope="row">{key}</th><td>{value === 0 ? 0 : value || "—"}</td></tr>)}</tbody></table>
    <h3>Event log</h3><pre>{s.log.join("\n") || "No events yet."}</pre>
  </details>;
}

export function App({ controller }: { controller: Controller }) {
  const s = useSyncExternalStore(controller.subscribe, controller.snapshot, controller.snapshot);
  const active = running(s);
  const status = s.phase === "waiting" ? "Measuring" : s.phase === "challenge" ? "Pulse confirmed" :
    s.phase === "idle" ? "Awaiting check" : "Check ended";
  const live = active && s.pulse !== null;
  const seconds = Math.min(30, Math.floor(s.elapsed / 1000));
  let mode = "Mock mode";
  if (s.real) mode = s.starting ? "Starting real measurement" : "Real measurement";
  else if (s.wasReal && (s.phase === "approved" || s.phase === "rejected")) mode = "Real measurement ended";
  return <main>
    <header><div className="brand"><img src="logo.svg" alt="" width="38" height="38" /><h1>PulseGate</h1></div>
      <span className="mode">{mode}{!s.real && s.unavailable && <small>Real measurement unavailable</small>}</span>
      <p>Agents propose. A live human approves.</p>
    </header>
    <Confirmation part={request} phase={s.phase} simulated={!s.wasReal} answer={controller.answer} />
    <section className="presence" aria-labelledby="presence-title">
      <div className="section-head"><h2 id="presence-title">Presence check</h2>
        <Button onClick={() => void controller.start()} disabled={active} className="start"><Play />Start check</Button></div>
      <div className="camera-option"><div><label id="camera-label" htmlFor="real">Use real camera measurement</label>
        <p id="camera-cost">Up to 30 seconds · uses one measurement credit</p></div>
        <Switch id="real" aria-labelledby="camera-label" aria-describedby="camera-cost" checked={s.real}
          disabled={!s.available || active} onCheckedChange={value => controller.selectReal(value)} /></div>
      {s.error ? <Alert variant="destructive"><CircleAlert /><AlertDescription>{s.notice}</AlertDescription></Alert>
        : s.notice && <p role="status">{s.notice}</p>}
      <div className={`instrument ${live ? "live" : ""}`}>
        <div className="instrument-head"><span><Activity />Pulse signal</span><span role="status">{status}</span></div>
        <div className="readout" aria-label="Pulse"><strong>{s.pulse === null ? "—" : Math.round(s.pulse)}</strong><span>bpm</span></div>
        {!(s.real || s.wasReal) && <svg className="trace" viewBox="0 0 480 68" preserveAspectRatio="none" aria-hidden="true">
          <defs><pattern id="grid" width="24" height="17" patternUnits="userSpaceOnUse"><path d="M0 17V0H24" /></pattern></defs>
          <rect width="480" height="68" fill="url(#grid)" />
          <polyline points={s.wave.map((v, i) => `${i * 480 / 159},${34 - 29 * v}`).join(" ")} />
        </svg>}
        <div className="window-time"><span>Measurement window</span><span>{seconds} / 30 s</span></div>
        <Progress aria-label="Measurement window" value={seconds} max={30} />
      </div>
      {s.real && active && <Camera state={s} controller={controller} />}
    </section>
    <Diagnostics state={s} />
  </main>;
}
