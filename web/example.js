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
const result = byId("decision-row");
const timer = byId("receipt");
const title = byId("request-title");
const requestTitle = title.textContent;
const label = approve.textContent;
let receipt;
let hold;
let decided = false;

function stopHold() {
  if (!hold) return;
  window.clearTimeout(hold.timer);
  window.clearInterval(hold.countdown);
  hold = undefined;
  approve.setAttribute("data-holding", "false");
  approve.setAttribute("data-ready", "false");
  approve.textContent = label;
  message.textContent = "Hold cancelled. Hold for 1.5 seconds to approve.";
}

function clearReceipt() {
  if (receipt) window.clearInterval(receipt.timer);
  receipt = undefined;
}

function startReceipt() {
  const current = { deadline: Date.now() + 120000 };
  receipt = current;
  // A background tab can miss ticks. Measure time left from the original deadline.
  current.refresh = () => {
    if (receipt !== current) return;
    const left = Math.max(0, Math.ceil((current.deadline - Date.now()) / 1000));
    timer.textContent = left ? "Single-use receipt · " + left + " s left" : "Receipt expired";
    if (!left) clearReceipt();
  };
  current.timer = window.setInterval(current.refresh, 1000);
  current.refresh();
}

function decide(approved) {
  if (decided) return;
  decided = true;
  stopHold();
  message.textContent = "";
  byId("controls").hidden = true;
  title.textContent = approved ? "Approved: €4,900" : "Rejected: €4,900";
  result.setAttribute("data-decision", approved ? "approved" : "rejected");
  result.hidden = false;
  state.textContent = approved ? "Simulated approval" : "Simulated rejection";
  timer.hidden = !approved;
  byId("no-receipt").hidden = approved;
  if (approved) startReceipt();
  reset.hidden = false;
  state.focus({ preventScroll: true });
}

function startHold(event) {
  if (decided || hold || document.hidden) return;
  const current = { key: event.key, pointerId: event.pointerId };
  hold = current;
  approve.setAttribute("data-holding", "true");
  message.textContent = "Holding to approve.";
  approve.textContent = "Keep holding…";
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    let ticks = 3;
    const showTime = () => {
      if (hold !== current || current.ready) return;
      approve.textContent = "Keep holding · " + (Math.max(1, ticks--) / 2).toFixed(1) + " s";
    };
    showTime();
    current.countdown = window.setInterval(showTime, 500);
  }
  current.timer = window.setTimeout(() => {
    if (hold !== current) return;
    if (document.hidden) return stopHold();
    window.clearInterval(current.countdown);
    current.ready = true;
    current.releaseBy = Date.now() + 3000;
    approve.setAttribute("data-ready", "true");
    approve.textContent = message.textContent = "Release to approve";
    current.timer = window.setTimeout(() => {
      if (hold === current) stopHold();
    }, 3000);
  }, 1500);
}

function releaseHold() {
  if (!hold?.ready || document.hidden || Date.now() >= hold.releaseBy) return stopHold();
  decide(true);
}

approve.addEventListener("keydown", event => {
  if (event.key !== " " && event.key !== "Enter") return;
  event.preventDefault();
  if (!event.repeat) startHold(event);
});
approve.addEventListener("keyup", event => {
  if (hold?.key === event.key) releaseHold();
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
approve.addEventListener("pointerup", event => {
  if (hold?.pointerId === event.pointerId) releaseHold();
});
for (const type of ["pointercancel", "pointerleave", "lostpointercapture"]) {
  approve.addEventListener(type, event => {
    if (hold?.pointerId === event.pointerId) stopHold();
  });
}
approve.addEventListener("contextmenu", event => event.preventDefault());
approve.addEventListener("blur", stopHold);
window.addEventListener("blur", stopHold);
window.addEventListener("pagehide", stopHold);
document.addEventListener("visibilitychange", () => {
  stopHold();
  receipt?.refresh();
});
window.addEventListener("pageshow", () => receipt?.refresh());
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
function updateAmount() {
  typed.disabled = !matches();
  const invalid = amount.value !== "" && typed.disabled;
  amount.setAttribute("aria-invalid", String(invalid));
  byId("approval-hint").textContent = invalid
    ? "Amount doesn’t match. Enter 4900 or 4,900."
    : typed.disabled ? "Enter 4900 or 4,900" : "Amount matches.";
}
amount.addEventListener("input", updateAmount);
typed.addEventListener("click", () => {
  if (!panel.hidden && matches()) decide(true);
});

reset.addEventListener("click", () => {
  if (!decided) return;
  decided = false;
  clearReceipt();
  timer.textContent = "";
  result.hidden = true;
  title.textContent = requestTitle;
  state.textContent = "";
  message.textContent = "Ready for your decision.";
  reset.hidden = panel.hidden = true;
  amount.value = "";
  updateAmount();
  toggle.setAttribute("aria-expanded", "false");
  byId("controls").hidden = false;
  approve.focus({ preventScroll: true });
});
