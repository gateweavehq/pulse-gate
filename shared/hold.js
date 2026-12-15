// Shared by the public example and the approval page. Keep passkey activation
// on the matching release, even when the hold timer has already elapsed.
window.approvalGesture = function approvalGesture(button, submit, prepare, releasedWhileWaiting) {
  const readyMs = 4000;
  let required = false;
  let active;

  function reset() {
    if (!active) return;
    window.clearTimeout(active.timer);
    if (active.countdown !== undefined) window.clearInterval(active.countdown);
    active = undefined;
    button.setAttribute("data-ready", "false");
    button.textContent = "Hold to approve";
    button.setAttribute("aria-label", instructions);
    button.setAttribute("data-holding", "false");
  }

  function expire(hold) {
    if (active !== hold) return;
    reset();
    button.textContent = "Hold again to approve";
    button.setAttribute("aria-label", button.textContent);
  }

  function start(event) {
    if (!required || button.hidden || button.disabled) return;
    if (event.type === "keydown") {
      if (event.key !== " " && event.key !== "Enter") return;
      event.preventDefault();
      if (event.repeat) return;
    } else if (event.button !== 0 || event.isPrimary === false) return;
    if (active) return;
    const hold = { key: event.key, pointerId: event.pointerId };
    const pending = prepare?.();
    hold.prepared = !pending;
    pending?.then(ok => {
      if (active !== hold) return;
      if (!ok) return reset();
      hold.prepared = true;
      if (hold.elapsed) arm();
    });
    active = hold;
    button.textContent = "Hold to approve";
    button.setAttribute("aria-label", instructions);
    button.setAttribute("data-holding", "true");
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      let ticks = 3;
      const display = () => { button.textContent = "Hold " + (ticks-- / 2).toFixed(1) + " s"; };
      display();
      hold.countdown = window.setInterval(display, 500);
    }
    function arm() {
      if (button.hidden || button.disabled || document.hidden) return reset();
      hold.ready = true;
      hold.expiresAt = Date.now() + readyMs;
      hold.timer = window.setTimeout(() => expire(hold), readyMs);
      button.setAttribute("data-ready", "true");
      button.textContent = "Release to approve";
      button.setAttribute("aria-label", button.textContent);
    }
    hold.timer = window.setTimeout(() => {
      if (active !== hold) return;
      if (button.hidden || button.disabled || document.hidden) return reset();
      hold.elapsed = true;
      window.clearInterval(hold.countdown);
      if (hold.prepared) return arm();
      button.textContent = "Keep holding…";
      button.setAttribute("aria-label", button.textContent);
    }, 1500);
  }

  const instructions = "Approve. Hold for 1.5 seconds with your finger, mouse, Space or Enter. Release to approve.";
  function release(event) {
    if (!active || event.key !== active.key || event.pointerId !== active.pointerId) return;
    // A release can reach the event queue before a delayed expiry timer.
    if (active.ready && Date.now() >= active.expiresAt) return expire(active);
    const { ready, elapsed } = active;
    reset();
    if (elapsed && !ready) return releasedWhileWaiting?.();
    if (ready && required && !button.hidden && !button.disabled && !document.hidden) return submit(event);
  }
  button.addEventListener("keyup", release);
  button.addEventListener("pointerup", release);
  button.addEventListener("click", event => {
    if (!required) return submit(event);
    event.preventDefault();
  });
  button.addEventListener("keydown", start);
  button.addEventListener("pointerdown", start);
  for (const type of ["blur", "pointerleave", "pointercancel", "lostpointercapture"]) {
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
      ? instructions : "Approve");
  };
};
