// Shared by the public example and the approval page. Only the timer can
// submit a guarded action. Native clicks (including keyboard repeats) cannot.
window.approvalGesture = function approvalGesture(button, submit) {
  let required = false;
  let active;

  function reset() {
    if (!active) return;
    window.clearTimeout(active.timer);
    if (active.countdown !== undefined) window.clearInterval(active.countdown);
    active = undefined;
    button.textContent = "Hold to approve";
    button.setAttribute("data-holding", "false");
  }

  function start(event) {
    if (!required || button.hidden || button.disabled) return;
    if (event.type === "keydown") {
      if (event.key !== " " && event.key !== "Enter") return;
      event.preventDefault();
      if (event.repeat) return;
    } else if (event.button !== 0 || event.isPrimary === false) return;
    if (active) return;
    const hold = {};
    active = hold;
    button.setAttribute("data-holding", "true");
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      let ticks = 3;
      const display = () => { button.textContent = "Hold " + (ticks-- / 2).toFixed(1) + " s"; };
      display();
      hold.countdown = window.setInterval(display, 500);
    }
    hold.timer = window.setTimeout(() => {
      if (active !== hold) return;
      reset();
      if (!button.hidden && !button.disabled && !document.hidden) return submit(event);
    }, 1500);
  }

  button.addEventListener("click", event => {
    if (!required) return submit(event);
    event.preventDefault();
  });
  button.addEventListener("keydown", start);
  button.addEventListener("pointerdown", start);
  for (const type of ["keyup", "blur", "pointerup", "pointerleave", "pointercancel", "lostpointercapture"]) {
    button.addEventListener(type, reset);
  }
  window.addEventListener("blur", reset);
  window.addEventListener("pagehide", reset);
  document.addEventListener("visibilitychange", reset);
  return function configure(guarded) {
    reset();
    required = guarded;
    button.textContent = required ? "Hold to approve" : "Approve";
    button.setAttribute("aria-label", required
      ? "Approve. Hold for 1.5 seconds with your finger, mouse, Space or Enter." : "Approve");
  };
};
