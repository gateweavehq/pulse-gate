import { useCallback, useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import { ArrowUpRight, Check, X } from "lucide-react";
import { Button } from "../components/ui/button";
import { Item, ItemActions, ItemContent, ItemDescription, ItemMedia, ItemTitle } from "../components/ui/item";
import type { StagingProposal, ProposalStatus } from "../types";
import type { Controller } from "./controller";

export function useStagingQueue(enabled: boolean, controller: Controller) {
  const [proposal, select] = useState<StagingProposal>();
  const [waiting, setWaiting] = useState(0);
  const [status, setStatus] = useState<ProposalStatus>("pending");
  const hidden = useRef(new Map<string, number>());
  const dismiss = useCallback(() => {
    if (proposal) hidden.current.set(proposal.id, proposal.expiresAt);
    controller.close();
    select(undefined);
    setStatus("pending");
  }, [controller, proposal]);

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    async function refresh() {
      const list = await window.pulsegate.pending();
      if (!live) return;
      for (const [id, expiry] of hidden.current) if (expiry <= Date.now()) hidden.current.delete(id);
      const queue = list.filter(p => !hidden.current.has(p.id) && p.expiresAt > Date.now());
      const selected = proposal ?? queue.at(-1);
      if (selected && !proposal) controller.review(selected);
      select(selected);
      setWaiting(queue.filter(p => p.id !== selected?.id).length);
    }
    const tick = () => void refresh().catch(() => {});
    tick();
    const timer = setInterval(tick, 1000);
    return () => { live = false; clearInterval(timer); };
  }, [enabled, proposal]);

  useEffect(() => {
    if (!proposal) return;
    return window.pulsegate.watchStatus(proposal.id, state => {
      if (state !== "pending") {
        controller.close();
        setStatus(state);
      }
    });
  }, [controller, proposal]);
  useEffect(() => {
    if (status === "pending") return;
    const timer = setTimeout(dismiss, 2500);
    return () => clearTimeout(timer);
  }, [dismiss, status]);
  return { proposal, status, waiting, dismiss };
}

function Handoff({ proposal }: { proposal: StagingProposal }) {
  const [image, setImage] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    QRCode.toDataURL(proposal.approvalUrl, { width: 200 }).then(url => { if (live) setImage(url); })
      .catch(() => { if (live) setError("QR code unavailable. Open the approval on this computer."); });
    return () => { live = false; };
  }, [proposal.approvalUrl]);
  // Shared queue messages omit device-specific fields. Required checks also
  // return the account on the nonce, so a relink cannot leave a stale heading.
  const [linked, setLinked] = useState("");
  useEffect(() => {
    if (proposal.approverName) return;
    let live = true;
    void window.pulsegate.status(proposal.id).then(result => {
      if (live && result.approverName) setLinked(result.approverName);
    }).catch(() => {});
    return () => { live = false; };
  }, [proposal.id, proposal.approverName]);
  const name = proposal.approverName || linked;
  return <div className="passkey-handoff"><h3>{name ? `Approve as ${name}` : "Approve with your passkey"}</h3>
    <Button onClick={() => void window.pulsegate.openApproval(proposal.id).catch(() => setError("Approval page unavailable."))}>Open approval page</Button>
    <p>{name ? `Or scan with the phone signed in as ${name}` : "Or scan with your phone"}</p>
    {image && <img src={image} width="200" height="200" alt="Approval QR code" />}
    <p>Reject on the approval page</p>{error && <p role="status">{error}</p>}
  </div>;
}

const euro = new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" });

export function StagingConfirmation({ proposal, waiting, status, dismiss, verified, paused, approverName }: ReturnType<typeof useStagingQueue> & { verified: boolean; approverName?: string; paused?: boolean }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!proposal) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [proposal]);
  if (!proposal) return <Item variant="outline">Waiting for an agent request</Item>;
  const approved = status === "approved" || status === "redeemed";
  const Icon = approved ? Check : status === "pending" ? ArrowUpRight : X;
  const seconds = Math.max(0, Math.ceil((proposal.expiresAt - now) / 1000));
  return <Item variant="outline" className={`request ${status !== "pending" ? "answered" : ""} ${approved ? "approved" : ""}`}>
    <ItemMedia variant="icon"><Icon /></ItemMedia>
    <ItemContent className="min-w-0 wrap-anywhere"><p className="request-kind">{proposal.args ? "Payment request" : proposal.tool}</p>
      <ItemTitle role="heading" aria-level={2} aria-label={proposal.summary} className="payment-title">
        {proposal.args ? <><span className="request-amount">{euro.format(proposal.args.amountMinor / 100)}</span>
        <span className="request-recipient"><span className="request-to">to</span> {proposal.args.recipient}</span></> : proposal.summary}
      </ItemTitle>
      {proposal.args && <ItemDescription className="request-summary">Agent request: {proposal.summary}</ItemDescription>}
      {proposal.requirePresence && <p>A live presence signal is required.</p>}
      <ItemDescription role="status">{approved ? "Approved · receipt issued to the agent" : status === "rejected" ? "Rejected"
        : status === "expired" ? "Expired" : `Expires in ${seconds} s`}</ItemDescription>
      {waiting > 0 && <p>{waiting} more waiting</p>}
      {status === "pending" && verified && seconds > 0 && <Handoff key={proposal.id} proposal={{ ...proposal, approverName: approverName || proposal.approverName }} />}
    </ItemContent>
    {status === "pending" && !paused && <ItemActions><Button variant="outline" onClick={dismiss}>Dismiss</Button></ItemActions>}
  </Item>;
}
