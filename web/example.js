const state = document.getElementById("state");
document.getElementById("approve").addEventListener("click", () => {
  state.textContent = "Approved — the agent could run this example action once.";
});
document.getElementById("reject").addEventListener("click", () => {
  state.textContent = "Rejected — the agent would receive no receipt.";
});
