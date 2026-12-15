// Shared by the public example and the approval page. Keep passkey activation
// on the matching release, even when the hold timer has already elapsed.
window.approvalGesture = function approvalGesture(button, submit, prepare, releasedWhileWaiting) {
  const readyMs = 4000;
  let required = false;
  let active;
  let inFlight = false;
  const message = document.getElementById("hold-message");

  async function submitOnce(event) {
    if (inFlight || button.disabled || button.hidden || document.hidden) return;
    inFlight = true;
    reset();
    try {
      return await submit(event);
    } finally {
      inFlight = false;
    }
  }

  function cancel(reason) {
    if (active?.ready) message.textContent = `Not approved: ${reason}. Hold again to approve.`;
    reset();
  }

  function secondContact(event) {
    if (!active) return;
    if (event.isPrimary === false || event.pointerId !== active.pointerId) {
      cancel("a second touch interrupted the hold");
    }
  }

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
    if (active && event.type !== "keydown") return secondContact(event);
    if (inFlight || !required || button.hidden || button.disabled) return;
    if (event.type === "keydown") {
      if (event.key !== " " && event.key !== "Enter") return;
      event.preventDefault();
      if (event.repeat) return;
    } else if (event.button !== 0 || event.isPrimary === false) return;
    if (active) return;
    message.textContent = "";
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
    if (ready && required) return submitOnce(event);
  }
  button.addEventListener("keyup", release);
  button.addEventListener("pointerup", release);
  button.addEventListener("click", event => {
    if (!required) return submitOnce(event);
    event.preventDefault();
  });
  button.addEventListener("keydown", start);
  button.addEventListener("pointerdown", start);
  const left = () => cancel("you left the button");
  const blur = () => cancel("the button lost focus");
  button.addEventListener("blur", blur);
  button.addEventListener("pointerleave", left);
  // Touch browsers implicitly capture the pointer and may suppress pointerleave.
  button.addEventListener("pointermove", event => {
    if (!active || active.pointerId !== event.pointerId) return;
    const rect = button.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right ||
        event.clientY < rect.top || event.clientY > rect.bottom) left();
  });
  for (const type of ["pointercancel", "lostpointercapture"]) {
    button.addEventListener(type, () => cancel("the hold was interrupted"));
  }
  // A second finger can land anywhere. Let start handle contacts on the button
  // so the same pointerdown cannot cancel one hold and start another.
  document.addEventListener("pointerdown", event => {
    if (event.target !== button) secondContact(event);
  }, true);
  document.addEventListener("touchstart", event => {
    if (event.touches.length > 1) cancel("a second finger touched the screen");
  }, { capture: true, passive: true });
  document.addEventListener("scroll", () => cancel("the page scrolled"), true);
  window.addEventListener("blur", blur);
  window.addEventListener("pagehide", blur);
  document.addEventListener("visibilitychange", blur);

  const link = document.getElementById("type-instead");
  const panel = document.getElementById("typed-confirm");
  const input = document.getElementById("approval-value");
  const label = document.getElementById("approval-label");
  const hint = document.getElementById("approval-hint");
  const approve = document.getElementById("typed-approve");
  let expected;
  let field = input;
  let prepared = false;
  let revision = 0;

  function sync() {
    link.hidden = !required || button.hidden;
    if (link.hidden) {
      reset();
      panel.hidden = true;
      link.setAttribute("aria-expanded", "false");
    }
    approve.disabled = panel.hidden || button.disabled || !prepared || field.value !== expected;
  }

  function validate() {
    const current = ++revision;
    prepared = false;
    sync();
    if (panel.hidden) return;
    if (field.value !== expected) {
      hint.textContent = field.value ? `That doesn't match. ${label.textContent}` : "";
      return;
    }
    // Only prepare the challenge here. WebAuthn needs a fresh user click.
    const pending = prepare?.();
    prepared = !pending;
    hint.textContent = pending ? "Preparing passkey request…" : "";
    sync();
    pending?.then(ok => {
      if (current !== revision) return;
      prepared = ok;
      hint.textContent = ok ? "" : "Enter the value again to retry.";
      sync();
    });
  }

  link.addEventListener("click", event => {
    event.preventDefault();
    if (link.hidden) return;
    reset();
    panel.hidden = false;
    link.setAttribute("aria-expanded", "true");
    message.textContent = "";
    field.focus();
    validate();
  });
  input.addEventListener("input", validate);
  approve.addEventListener("click", event => {
    sync();
    if (approve.disabled || inFlight) return;
    prepared = false;
    sync();
    return submitOnce(event).finally(() => {
      if (!panel.hidden && field.value === expected) hint.textContent = "Enter the value again to retry.";
    });
  });

  function configure(guarded, amountMinor, resource) {
    reset();
    revision++;
    message.textContent = hint.textContent = input.value = "";
    required = guarded;
    button.textContent = required ? "Hold to approve" : "Approve";
    button.setAttribute("aria-label", required ? instructions : "Approve");
    panel.hidden = true;
    prepared = false;
    link.setAttribute("aria-expanded", "false");
    // Whole euros omit .00. Otherwise keep both cent digits, including trailing zeros.
    const payment = Number.isInteger(amountMinor);
    expected = resource ?? "APPROVE";
    if (payment) {
      expected = amountMinor % 100 === 0 ? String(amountMinor / 100) : String(amountMinor).padStart(3, "0");
    }
    field = resource ? document.getElementById("delete-target") : input;
    input.hidden = label.hidden = Boolean(resource);
    input.inputMode = payment ? "numeric" : "text";
    const subject = resource ? "the resource name" : payment ? "the amount" : "APPROVE";
    link.textContent = `Can't hold? Type ${subject} instead`;
    label.textContent = `Type ${expected} to confirm${payment ? " the amount" : ""}`;
    sync();
  }
  return { configure, sync, validate };
};
