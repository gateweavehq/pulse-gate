import { consentSummary, consentText } from "../../shared/consent.cjs";
import { SESSION_MS } from "../session";
import { Guide } from "./Guide";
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
import { type Controller, request, running, type Snapshot } from "./controller";

export function GlassesHint({ visible, choose, issued, compact }: {
  visible: boolean;
  choose: (value: boolean) => void;
  issued: boolean;
  compact?: boolean;
}) {
  return <div className={compact ? "flex flex-wrap items-center justify-center gap-x-2 text-center text-xs" : "text-center text-sm"}>
    <p aria-live="polite">{visible && "Looks like you're wearing glasses. Head turns work better."}</p>
    {visible && <>
      {(issued || compact) && <p>This choice applies from your next check.</p>}
      <div className={compact ? "flex gap-2" : "mt-2 flex flex-wrap justify-center gap-2"}>
        <Button size={compact ? "xs" : "default"} onClick={() => choose(true)}>Use head turns</Button>
        <Button size={compact ? "xs" : "default"} variant="outline" onClick={() => choose(false)}>Keep eye step</Button>
      </div>
    </>}
  </div>;
}

function CheckDetails({ state: s }: { state: Snapshot }) {
  const rows = [
    ["Elapsed time", `${(s.elapsed / 1000).toFixed(1)} s`], ["Camera resolution", s.resolution],
    ["Measured frame rate", s.fps !== null && `${s.fps} fps`], ["SDK status", s.status], ["Validation code", s.code],
    ["Challenge", s.challenge && instructions[s.challenge]], ["Steps completed", `${s.completed.length} of 3`],
    ...s.completed.map(({ action, reactionMs }, i) => [`Step ${i + 1}`, `${instructions[action]} · ${reactionMs} ms reaction`]),
    ["Prompt appeared", s.challenge && `${(s.promptedAt / 1000).toFixed(1)} s`],
    ["Last data", s.lastData !== null && `${(Math.max(0, s.elapsed - s.lastData) / 1000).toFixed(1)} s ago`],
  ];
  return <details><summary><SlidersHorizontal />Check details<ChevronDown className="chevron" /></summary>
    <table aria-label="Measurement details"><tbody>{rows.map(([key, value]) => <tr key={String(key)}>
      <th scope="row">{key}</th><td>{value === 0 ? 0 : value || "Unavailable"}</td></tr>)}</tbody></table>
    <h3>Event log</h3><pre>{s.log.join("\n") || "No events yet."}</pre>
  </details>;
}

export function App({ controller, staging = false }: { controller: Controller; staging?: boolean }) {
  const s = useSyncExternalStore(controller.subscribe, controller.snapshot, controller.snapshot);
  const queue = useStagingQueue(staging, controller);
  const active = running(s);
  const paused = s.phase === "paused";
  const consent = s.phase === "consent";
  const busy = s.phase === "submitting";
  const status = s.phase === "waiting" ? "Measuring" : s.phase === "verified" ? "Signal detected" :
    consent ? "Awaiting consent" : busy ? "Connecting…" : s.phase === "idle" ? "Awaiting check" : "Check ended";
  const verified = s.phase === "verified";
  const quality = s.code !== 0 ? "Waiting for a clear view" :
    s.stableAt === null || s.elapsed - s.stableAt > 1500 ? "Finding signal" : "Good";
  const seconds = Math.ceil(s.remaining / 1000);
  let mode = "Mock mode";
  if (verified && s.wasReal) mode = "Real measurement ended";
  else if (s.real) mode = s.starting ? "Starting real measurement" : "Real measurement";
  else if (s.wasReal && (s.phase === "approved" || s.phase === "rejected")) mode = "Real measurement ended";
  const blocked = busy || active || verified || (paused && seconds > 0) ||
    (staging && (!queue.proposal || queue.status !== "pending" || (!!queue.proposal.requirePresence && !s.real)));
  const platform = typeof navigator === "undefined" ? "" : navigator.platform || "";
  const reduced = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  return <main className={reduced ? undefined : "presence-motion"} data-phase={s.phase} data-platform={platform.startsWith("Win") ? "windows" : platform.startsWith("Mac") ? "mac" : undefined}>
    <Guide state={s} reduced={reduced} />
    <header><div className="brand"><img src="logo-light.svg" alt="" width="24" height="24" /><h1>PulseGate</h1></div>
      <p>Agents propose. A live human approves.</p>
      <span className="mode">{staging && "Staging · "}{mode}{!s.real && s.unavailable && <small>Real measurement unavailable</small>}</span>
    </header>
    {staging ? <StagingConfirmation {...queue} approverName={s.approverName} paused={paused} verified={verified && s.remaining > 0} /> : <Confirmation part={request} phase={s.phase} simulated={!s.wasReal} answer={controller.answer} />}
    <section className="presence" aria-labelledby="presence-title">
      {active && <GlassesHint visible={s.glassesHint} compact={!s.countdown} choose={controller.chooseTurnsOnly} issued={!!queue.proposal?.requirePresence} />}
      <div className="section-head"><h2 id="presence-title">Live check</h2>
        {s.previewOnly && <Button variant="outline" onClick={controller.close}>Cancel</Button>}
        {active || busy ? <Button variant="outline" onClick={controller.close}>Cancel</Button>
          : !paused && !consent && <Button onClick={() => controller.start()} disabled={blocked} className="start"><Play />{s.timedOut ? "Try again" : "Start check"}</Button>}</div>
      {consent && <fieldset className="consent" aria-label="Camera consent">
        <ul id="consent-summary">{consentSummary.map(line => <li key={line}>{line}</li>)}</ul>
        {!s.real && <p>This simulation uses no camera and sends no result.</p>}
        {s.real && s.recordEnabled && <p>Developer recording is on. Video, stills and check logs will be saved on this computer until you delete them.</p>}
        <div className="section-head">
          <Button variant="outline" onClick={controller.close}>Cancel</Button>
          <Button aria-describedby="consent-summary" onClick={() => void controller.continueCheck()}>Continue</Button>
        </div>
        <details><summary>Details<ChevronDown className="chevron" /></summary>
          <p id="consent-text">{consentText}</p>
        </details>
      </fieldset>}
      {!paused && !active && !consent && <div className="camera-option"><div><label id="camera-label" htmlFor="real">Use real camera measurement</label>
        <p id="camera-cost">Up to {SESSION_MS / 1000} seconds · uses one measurement credit</p></div>
        <Switch id="real" aria-labelledby="camera-label" aria-describedby="camera-cost" checked={s.real}
          disabled={!s.available || active || verified || busy || paused} onCheckedChange={value => controller.selectReal(value)} /></div>}
      {!active && !consent && !busy && !verified && <div className="camera-option">
        <label htmlFor="turns-only">Head turns only (better with glasses)</label>
        <Switch id="turns-only" checked={s.turnsOnly} onCheckedChange={value => controller.setTurnsOnly(value)} />
      </div>}
      {s.offerTurns && !s.turnsOnly && (active || s.phase === "idle") &&
        <Button variant="outline" onClick={controller.switchToTurns}>Wearing glasses? Switch to head turns</Button>}
      {s.error && <Alert variant="destructive"><CircleAlert /><AlertDescription>{s.notice}</AlertDescription></Alert>}
      <div role="status" aria-live="polite" aria-atomic="true">
        {!s.error && <span className={s.notice ? undefined : "sr-only"}>{s.notice || status}</span>}
      </div>
      {paused && <div className="camera-option">
        <Button onClick={() => controller.start()} disabled={blocked}>{seconds ? `Re-check in ${seconds} s` : "Re-check"}</Button>
        <Button variant="outline" onClick={staging ? queue.dismiss : controller.close}>Defer</Button>
      </div>}
      {(active || verified || s.previewOnly) && <Camera state={s} controller={controller} />}
      {!paused && <div className="instrument">
        <div className="instrument-head"><span><Activity />Live presence signal</span><span>{status}</span></div>
        {active && <p>Signal quality · {quality}</p>}
        {active && <div aria-hidden="true" className="quality-indicator" data-good={quality === "Good"} />}
        {(active || verified) && <div className="window-time"><span>{verified ? "Approval expires in" : "Time remaining"}</span><span>{seconds} s</span></div>}
        {active && <Progress aria-label="Measurement time remaining" value={s.remaining} max={s.budget} />}
      </div>}
    </section>
    {!paused && <CheckDetails state={s} />}
  </main>;
}
