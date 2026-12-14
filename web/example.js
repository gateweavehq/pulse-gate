const state = document.getElementById("state");
const receipt = document.getElementById("receipt");
const countdown = document.getElementById("countdown");
let timer;

document.getElementById("approve").addEventListener("click", () => {
  clearInterval(timer);
  state.textContent = "Approved. The agent redeemed the receipt once.";
  receipt.hidden = false;
  const expires = Date.now() + 120000;
  function tick() {
    const seconds = Math.ceil((expires - Date.now()) / 1000);
    countdown.textContent = seconds > 0 ? "Receipt expires in " + seconds + " s" : "Expired";
    if (seconds <= 0) clearInterval(timer);
  }
  tick();
  timer = setInterval(tick, 1000);
});

document.getElementById("redeem").addEventListener("click", () => {
  state.textContent = "Refused: this receipt was already used.";
});

document.getElementById("reject").addEventListener("click", () => {
  clearInterval(timer);
  receipt.hidden = true;
  state.textContent = "Rejected. The agent receives no receipt.";
});
