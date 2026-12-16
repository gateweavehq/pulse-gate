const byId = id => document.getElementById(id);
const approve = byId("approve");
const reject = byId("reject");
const toggle = byId("type-instead");
const panel = byId("typed-confirm");
const amount = byId("approval-value");
const typed = byId("typed-approve");
const reset = byId("reset");
const state = byId("state");
const message = byId("hold-message");
const label = approve.textContent;
let hold;
let decided = false;

function stopHold() {
  if (!hold) return;
  window.clearTimeout(hold.timer);
  window.clearInterval(hold.countdown);
  hold = undefined;
  approve.setAttribute("data-holding", "false");
  approve.textContent = label;
  message.textContent = "Hold cancelled. Hold for 1.5 seconds to approve.";
}

function decide(approved) {
  if (decided) return;
  decided = true;
  stopHold();
  message.textContent = "";
  byId("controls").hidden = true;
  state.textContent = approved
    ? "Approved. Your agent got a receipt for this payment only. It works once and expires in 120 seconds."
    : "Rejected. Your agent got nothing it can use.";
  reset.hidden = false;
  state.focus({ preventScroll: true });
}

function startHold(event) {
  if (decided || hold || document.hidden) return;
  const current = { key: event.key, pointerId: event.pointerId };
  hold = current;
  approve.setAttribute("data-holding", "true");
  message.textContent = "Holding to approve.";
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    let ticks = 3;
    const showTime = () => { approve.textContent = "Hold " + (ticks-- / 2).toFixed(1) + " s"; };
    showTime();
    current.countdown = window.setInterval(showTime, 500);
  }
  current.timer = window.setTimeout(() => {
    if (hold !== current) return;
    if (document.hidden) return stopHold();
    decide(true);
  }, 1500);
}

approve.addEventListener("keydown", event => {
  if (event.key !== " " && event.key !== "Enter") return;
  event.preventDefault();
  if (!event.repeat) startHold(event);
});
approve.addEventListener("keyup", event => {
  if (hold?.key === event.key) stopHold();
});
approve.addEventListener("pointerdown", event => {
  if (event.button === 0 && event.isPrimary !== false) startHold(event);
});
approve.addEventListener("pointermove", event => {
  // Touch pointers may stay captured even when the finger slides off.
  if (hold?.pointerId !== event.pointerId) return;
  const rect = approve.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right ||
      event.clientY < rect.top || event.clientY > rect.bottom) stopHold();
});
for (const type of ["pointerup", "pointercancel", "pointerleave", "lostpointercapture"]) {
  approve.addEventListener(type, event => {
    if (hold?.pointerId === event.pointerId) stopHold();
  });
}
approve.addEventListener("contextmenu", event => event.preventDefault());
approve.addEventListener("blur", stopHold);
window.addEventListener("blur", stopHold);
window.addEventListener("pagehide", stopHold);
document.addEventListener("visibilitychange", stopHold);
reject.addEventListener("click", () => decide(false));

toggle.addEventListener("click", () => {
  if (decided) return;
  stopHold();
  message.textContent = "";
  panel.hidden = !panel.hidden;
  toggle.setAttribute("aria-expanded", String(!panel.hidden));
  if (!panel.hidden) amount.focus();
});
const matches = () => amount.value === "4900" || amount.value === "4,900";
amount.addEventListener("input", () => {
  typed.disabled = !matches();
  byId("approval-hint").textContent = typed.disabled ? "Enter 4900 or 4,900" : "Amount matches.";
});
typed.addEventListener("click", () => {
  if (!panel.hidden && matches()) decide(true);
});

reset.addEventListener("click", () => {
  if (!decided) return;
  decided = false;
  state.textContent = "";
  message.textContent = "Ready for your decision.";
  reset.hidden = panel.hidden = typed.disabled = true;
  amount.value = "";
  byId("approval-hint").textContent = "Enter 4900 or 4,900";
  toggle.setAttribute("aria-expanded", "false");
  byId("controls").hidden = false;
  approve.focus({ preventScroll: true });
});
