// Shared by the public example and the approval page. Keep passkey activation
// on the matching release, even when the hold timer has already elapsed.
window.approvalGesture = function approvalGesture(button, submit, prepare, releasedWhileWaiting) {
  function paymentForms(amountMinor, currency = "EUR") {
    const places = { EUR: 2 }[currency];
    const digits = String(amountMinor).padStart(places + 1, "0");
    const whole = digits.slice(0, digits.length - places);
    const fraction = digits.slice(whole.length);
    const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    const expected = Number(fraction) ? `${whole}.${fraction}` : whole;
    const forms = new Set([expected]);
    if (expected === whole) forms.add(grouped);
    if (places) {
      forms.add(`${whole}.${fraction}`);
      forms.add(`${grouped}.${fraction}`);
      forms.add(`${whole},${fraction}`);
      forms.add(`${grouped.replaceAll(",", ".")},${fraction}`);
    }
    return { expected, forms };
  }

  const readyMs = 4000;
  let required = false;
  let active;
  let inFlight = false;
  const message = document.getElementById("hold-message");

  const recipient = document.getElementById("recognise-recipient");
  const check = document.getElementById("recipient-check");
  const missingRecipient = () => !check.hidden && !recipient.checked;

  function requireRecipient(required) {
    recipient.checked = false;
    check.hidden = document.getElementById("recipient-help").hidden = !required;
  }

  async function submitOnce(event, typed = false) {
    if (inFlight || missingRecipient() || button.disabled || button.hidden || document.hidden) return;
    inFlight = true;
    reset();
    try {
      return await submit(event, typed);
    } finally {
      inFlight = false;
    }
  }

  function cancel(reason) {
    if (active?.ready) message.textContent = `Not approved: ${reason}. Hold again to approve.`;
    else if (active) button.setAttribute("data-hold-reset", "true");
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
    button.removeAttribute("data-hold-step");
    button.removeAttribute("data-hold-wait");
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
    if (inFlight || !required || missingRecipient() || button.hidden || button.disabled) return;
    if (event.type === "keydown") {
      if (event.key !== " " && event.key !== "Enter") return;
      event.preventDefault();
      if (event.repeat) return;
    } else if (event.button !== 0 || event.isPrimary === false) return;
    if (active) return;
    const repeated = message.textContent === shortPress;
    button.removeAttribute("data-hold-reset");
    message.textContent = "";
    const hold = { repeated, started: event.timeStamp, key: event.key, pointerId: event.pointerId };
    // Mouse activation starts at pointerdown. A late challenge must not
    // extend the release window beyond that activation.
    if (event.pointerType === "mouse") hold.mouseDeadline = event.timeStamp + 4500;
    const pending = prepare?.();
    hold.prepared = !pending;
    pending?.then((ok) => {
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
      const display = () => {
        button.setAttribute("data-hold-step", String(ticks));
        button.textContent = "Hold " + (ticks-- / 2).toFixed(1) + " s";
      };
      display();
      hold.countdown = window.setInterval(display, 500);
    }
    function arm() {
      if (button.hidden || button.disabled || document.hidden) return reset();
      const remaining =
        hold.mouseDeadline === undefined ? readyMs : Math.min(readyMs, hold.mouseDeadline - performance.now());
      if (remaining <= 0) return expire(hold);
      hold.ready = true;
      button.removeAttribute("data-hold-wait");
      hold.expiresAt = Date.now() + remaining;
      hold.timer = window.setTimeout(() => expire(hold), remaining);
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
      button.setAttribute("data-hold-wait", "true");
      button.textContent = "Keep holding…";
      button.setAttribute("aria-label", button.textContent);
    }, 1500);
  }

  const instructions =
    "Hold to approve. Hold for 1.5 seconds with your finger, mouse, Space or Enter. Release to approve.";
  function release(event) {
    if (!active || event.key !== active.key || event.pointerId !== active.pointerId) return;
    // A release can reach the event queue before a delayed expiry timer.
    if (
      active.ready &&
      (Date.now() >= active.expiresAt ||
        (active.mouseDeadline !== undefined && performance.now() >= active.mouseDeadline))
    )
      return expire(active);
    const { ready, elapsed, repeated } = active;
    reset();
    if (elapsed && !ready) return releasedWhileWaiting?.();
    if (ready && required) return submitOnce(event);
    if (repeated || event.key) expand();
    explain();
  }
  const shortPress = "Press and hold for 1.5 seconds, then release.";
  let feedbackTimer;
  function explain() {
    message.textContent = shortPress;
    window.clearTimeout(feedbackTimer);
    feedbackTimer = window.setTimeout(() => {
      if (message.textContent === shortPress) message.textContent = "";
    }, 6000);
  }
  button.addEventListener("keyup", release);
  button.addEventListener("pointerup", release);
  button.addEventListener("click", (event) => {
    if (!required) return submitOnce(event);
    event.preventDefault();
    if (inFlight || button.disabled || active) return;
    if (event.detail === 0 && !toggle.hidden) expand();
    if (!message.textContent) explain();
  });
  // A long press must not select the label or open the callout menu (iOS
  // Safari ignores unprefixed user-select). Only matters while a hold is required.
  for (const type of ["selectstart", "contextmenu"]) {
    button.addEventListener(type, (event) => {
      if (required) event.preventDefault();
    });
  }
  button.addEventListener("keydown", start);
  button.addEventListener("pointerdown", start);
  const left = () => cancel("you left the button");
  const blur = () => cancel("the button lost focus");
  button.addEventListener("blur", blur);
  button.addEventListener("pointerleave", left);
  // Touch browsers implicitly capture the pointer and may suppress pointerleave.
  button.addEventListener("pointermove", (event) => {
    if (!active || active.pointerId !== event.pointerId) return;
    const rect = button.getBoundingClientRect();
    if (
      event.clientX < rect.left ||
      event.clientX > rect.right ||
      event.clientY < rect.top ||
      event.clientY > rect.bottom
    )
      left();
  });
  for (const type of ["pointercancel", "lostpointercapture"]) {
    button.addEventListener(type, () => cancel("the hold was interrupted"));
  }
  // A second finger can land anywhere. Let start handle contacts on the button
  // so the same pointerdown cannot cancel one hold and start another.
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (event.target !== button) secondContact(event);
    },
    true,
  );
  document.addEventListener(
    "touchstart",
    (event) => {
      if (event.touches.length > 1) cancel("a second finger touched the screen");
    },
    { capture: true, passive: true },
  );
  // Track each scroller separately so momentum predating a hold can finish.
  const scrolling = new WeakMap();
  document.addEventListener("scrollend", (event) => scrolling.delete(event.target), true);
  document.addEventListener(
    "scroll",
    (event) => {
      const target = event.target ?? document;
      const last = scrolling.get(target);
      const now = Date.now();
      scrolling.set(target, now);
      // Older browsers lack scrollend. Treat a pause as the end of a scroll.
      if (last !== undefined && ("onscrollend" in target || now - last < 150)) return;
      if (!active || event.timeStamp <= active.started) return;
      cancel("the page scrolled");
    },
    true,
  );
  window.addEventListener("blur", blur);
  window.addEventListener("pagehide", blur);
  document.addEventListener("visibilitychange", blur);

  const toggle = document.getElementById("type-instead");
  const panel = document.getElementById("typed-confirm");
  const input = document.getElementById("approval-value");
  const label = document.getElementById("approval-label");
  const hint = document.getElementById("approval-hint");
  const approve = document.getElementById("typed-approve");
  let matches;
  let field = input;
  let prepared = false;
  let revision = 0;

  function syncControls(disabled = false, description) {
    const blocked = missingRecipient();
    button.disabled = disabled || blocked;
    button.setAttribute("aria-disabled", String(button.disabled));
    toggle.disabled = blocked;
    toggle.setAttribute("aria-disabled", String(blocked));
    if (blocked) toggle.setAttribute("aria-describedby", "recipient-help");
    else toggle.removeAttribute("aria-describedby");
    const reasons = [description, blocked && "recipient-help"].filter(Boolean);
    if (reasons.length) button.setAttribute("aria-describedby", reasons.join(" "));
    else button.removeAttribute("aria-describedby");
    sync();
  }

  function sync() {
    toggle.hidden = !required || button.hidden;
    if (toggle.hidden || missingRecipient()) {
      reset();
      panel.hidden = true;
      toggle.setAttribute("aria-expanded", "false");
    }
    approve.disabled = panel.hidden || button.disabled || !prepared || !matches(field.value.trim());
  }

  function validate() {
    const current = ++revision;
    prepared = false;
    sync();
    if (panel.hidden) return;
    if (!matches(field.value.trim())) {
      hint.textContent = field.value ? `That doesn't match. ${label.textContent}` : "";
      return;
    }
    // Only prepare the challenge here. WebAuthn needs a fresh user click.
    const pending = prepare?.();
    prepared = !pending;
    hint.textContent = pending ? "Preparing passkey request…" : "";
    sync();
    pending?.then((ok) => {
      if (current !== revision) return;
      prepared = ok;
      hint.textContent = ok ? "" : "Enter the value again to retry.";
      sync();
    });
  }

  function expand() {
    if (toggle.hidden || missingRecipient()) return;
    reset();
    panel.hidden = false;
    toggle.setAttribute("aria-expanded", "true");
    message.textContent = "";
    field.focus();
    validate();
  }
  toggle.addEventListener("click", (event) => {
    event.preventDefault();
    expand();
  });
  input.addEventListener("input", validate);
  approve.addEventListener("click", (event) => {
    sync();
    if (approve.disabled || inFlight) return;
    prepared = false;
    sync();
    return submitOnce(event, true).finally(() => {
      if (!panel.hidden) validate();
    });
  });

  function configure(guarded, amountMinor, resource, currency) {
    reset();
    button.removeAttribute("data-hold-reset");
    revision++;
    message.textContent = hint.textContent = input.value = "";
    required = guarded;
    button.textContent = required ? "Hold to approve" : "Approve";
    button.setAttribute("aria-label", required ? instructions : "Approve");
    panel.hidden = true;
    prepared = false;
    toggle.setAttribute("aria-expanded", "false");
    const payment = Number.isInteger(amountMinor) ? paymentForms(amountMinor, currency) : undefined;
    const expected = resource ?? payment?.expected ?? "APPROVE";
    if (resource) matches = (value) => value === resource;
    else if (payment) matches = (value) => payment.forms.has(value);
    else matches = (value) => value.toUpperCase() === expected;
    field = resource ? document.getElementById("delete-target") : input;
    input.hidden = label.hidden = Boolean(resource);
    input.inputMode = payment ? "decimal" : "text";
    const subject = resource ? "the resource name" : payment ? "the amount" : "APPROVE";
    toggle.textContent = `Can't hold? Type ${subject} instead`;
    label.textContent = `Type ${expected} to confirm${payment ? " the amount" : ""}`;
    sync();
  }
  function collapse() {
    revision++;
    prepared = false;
    panel.hidden = true;
    toggle.setAttribute("aria-expanded", "false");
    sync();
    toggle.focus();
  }
  return { configure, syncControls, validate, collapse, requireRecipient, missingRecipient };
};
