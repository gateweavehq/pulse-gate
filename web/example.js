const state = document.getElementById("state");
const receipt = document.getElementById("receipt");
const countdown = document.getElementById("countdown");
let timer;
let expires;
let decided = false;

function decide() {
  if (decided) return false;
  decided = true;
  approval.configure(false);
  document.getElementById("approve").hidden = true;
  document.getElementById("reject").hidden = true;
  return true;
}

const approval = window.approvalGesture(document.getElementById("approve"), () => {
  if (!decide()) return;
  state.textContent = "Approved. The agent redeemed the receipt once.";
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
approval.configure(true, 490000);

document.getElementById("redeem").addEventListener("click", () => {
  if (!expires) return;
  state.role = "alert";
  state.textContent = Date.now() >= expires ? "This receipt expired" : "Refused: this receipt was already used.";
});

document.getElementById("reject").addEventListener("click", () => {
  if (!decide()) return;
  receipt.hidden = true;
  state.textContent = "Rejected. The agent receives no receipt.";
});
