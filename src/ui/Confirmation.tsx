import { useEffect, useRef } from "react";
import { ArrowUpRight, Check, LockKeyhole, X } from "lucide-react";
import type { GateState } from "../types";
import { Item, ItemActions, ItemContent, ItemDescription, ItemMedia, ItemTitle } from "../components/ui/item";
import { Button } from "../components/ui/button";
import type { ApprovalRequest, ApprovalResponse } from "./controller";

interface ConfirmationProps {
  part: ApprovalRequest;
  phase: GateState;
  simulated: boolean;
  answer(response: ApprovalResponse): void;
}

export function Confirmation({ part, phase, simulated, answer }: ConfirmationProps) {
  const ready = phase === "verified";
  const approve = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (ready) approve.current?.focus({ preventScroll: true });
  }, [ready]);
  const approved = phase === "approved";
  const done = approved || phase === "rejected";
  const Icon = done ? (approved ? Check : X) : ArrowUpRight;
  const respond = (approved: boolean) => answer({ id: part.approval.id, approved });
  let description = "Start a presence check to unlock approval.";
  if (phase === "waiting") description = "Follow the prompts while we check for a live presence signal.";
  if (phase === "paused") description = "Review the request before trying again.";
  if (ready) description = "Live presence signal detected. You can approve or reject.";
  if (approved) description = simulated ? "Approved in mock mode." : "Approved locally. Measurement stopped.";
  if (phase === "rejected") description = "Rejected. The request was declined.";

  return <Item variant="outline" className={`request ${done ? "answered" : ""} ${approved ? "approved" : ""}`}>
    <ItemMedia variant="icon"><Icon /></ItemMedia>
    <ItemContent>
      <ItemTitle role="heading" aria-level={2}>{part.input.summary}</ItemTitle>
      <ItemDescription role="status" id="request-help">{description}</ItemDescription>
    </ItemContent>
    {!done && phase !== "paused" && <ItemActions>
      <Button variant="outline" onClick={() => respond(false)}>Reject</Button>
      <Button ref={approve} className="approve-button" disabled={!ready} aria-describedby="request-help" onClick={() => respond(true)}>{ready ? <Check /> : <LockKeyhole />}Approve</Button>
    </ItemActions>}
  </Item>;
}
