const state = document.getElementById("state");
const receipt = document.getElementById("receipt");
const countdown = document.getElementById("countdown");
const review = document.getElementById("review");
const start = document.getElementById("review-payment");
const approve = document.getElementById("approve");
const reject = document.getElementById("reject");
const reset = document.getElementById("reset");
const reuse = document.getElementById("reuse-result");
let timer;
let expires;
let decided = false;

function decide(result) {
  if (decided) return false;
  decided = true;
  review.hidden = start.hidden = approve.hidden = reject.hidden = true;
  approval.configure(false);
  reset.hidden = false;
  state.textContent = result;
  state.focus();
  return true;
}

const approval = window.approvalGesture(approve, () => {
  if (review.hidden || !decide("Approved. The agent redeemed the receipt once.")) return;
  receipt.hidden = false;
  expires = Date.now() + 120000;
  function tick() {
    const seconds = Math.ceil((expires - Date.now()) / 1000);
    countdown.textContent = seconds > 0 ? "Receipt expires in " + seconds + " s" : "Expired";
    if (seconds <= 0) clearInterval(timer);
  }
  tick();
  timer = setInterval(tick, 1000);
});

document.getElementById("recognise-recipient").addEventListener("change", () => approval.syncControls());
document.getElementById("wrong-recipient").addEventListener("click", () => {
  if (!review.hidden) decide("Rejected. Wrong recipient. The agent receives no receipt.");
});

start.addEventListener("click", () => {
  if (decided) return;
  start.hidden = true;
  review.hidden = approve.hidden = false;
  approval.requireRecipient(true);
  approval.configure(true, 490000);
  approval.syncControls();
  document.getElementById("request-title").focus();
});

reset.addEventListener("click", () => {
  if (!decided) return;
  clearInterval(timer);
  expires = undefined;
  decided = false;
  approval.requireRecipient(false);
  reset.hidden = receipt.hidden = true;
  start.hidden = reject.hidden = false;
  reuse.textContent = countdown.textContent = "";
  state.textContent = "Waiting for your decision.";
  start.focus();
});

document.getElementById("redeem").addEventListener("click", () => {
  if (!expires) return;
  reuse.textContent = Date.now() >= expires ? "This receipt expired" : "Refused: this receipt was already used.";
});

reject.addEventListener("click", () => {
  decide("Rejected. The agent receives no receipt.");
});
