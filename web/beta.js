const params = new URLSearchParams(location.search);
const source = params.get("src") || "direct";
const src = ["daily", "devto", "reel", "linkedin", "github", "direct"].includes(source) ? source : "other";
const form = document.querySelector("form");
const email = form.elements.email;
const button = form.querySelector("button");
const error = document.querySelector("#error");
const counter = document.querySelector("#seats");
const notice = document.querySelector("#notice");

if (params.has("confirmed")) {
  if (params.get("confirmed") === "1") {
    const rank = params.get("n");
    notice.textContent = /^[1-9][0-9]*$/.test(rank)
      ? `Email confirmed. You're number ${rank} in line.`
      : "Email confirmed. You're on the list.";
    if (params.get("seat") === "0") {
      notice.textContent += " All founding seats are taken right now, so you are on the waitlist. If a seat frees up, you move up.";
    }
    document.querySelector("#signup").hidden = true;
  } else {
    notice.textContent = "This confirmation link is not valid or has expired. Sign up again to get a new one.";
  }
} else if (params.has("left")) {
  notice.textContent = params.get("left") === "1"
    ? "You have left the beta list. Your email address is deleted."
    : "This leave link is not valid. Email us and we will remove you.";
}
if (notice.textContent) {
  notice.hidden = false;
  notice.focus();
}

let widget;
let turnstileToken;

function renderChallenge(sitekey) {
  const container = document.querySelector("#challenge");
  const script = document.createElement("script");
  script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
  script.onerror = () => {
    error.textContent = "Verification could not load. Refresh the page to try again.";
  };
  script.onload = () => {
    container.hidden = false;
    widget = turnstile.render(container, {
      sitekey,
      action: "beta-signup",
      callback(token) {
        turnstileToken = token;
        button.disabled = false;
      },
      "expired-callback"() {
        turnstileToken = undefined;
        button.disabled = true;
      },
      "error-callback"() {
        turnstileToken = undefined;
        button.disabled = true;
        error.textContent = "Verification failed. Please try again.";
      },
    });
  };
  document.head.append(script);
}

async function showSeats() {
  button.disabled = true;
  try {
    const response = await fetch("/api/beta/stats");
    if (!response.ok) throw new Error();
    const { taken, seats, full, challenge } = await response.json();
    counter.textContent = full
      ? `All ${seats} founding seats are taken. Join the waitlist.`
      : `${taken} of ${seats} founding seats taken`;
    if (full) button.textContent = "Join the waitlist";
    if (challenge && !document.querySelector("#signup").hidden) {
      renderChallenge(challenge.sitekey);
      return;
    }
  } catch {
    counter.textContent = "Seat count unavailable.";
  }
  button.disabled = false;
}
showSeats();

function showError(message) {
  error.textContent = message;
  email.setAttribute("aria-invalid", String(Boolean(message)));
}

email.addEventListener("input", () => {
  showError("");
});
form.addEventListener("submit", async event => {
  event.preventDefault();
  if (button.disabled) return;
  showError("");
  const invalid = "Enter a valid email address.";
  if (!email.validity.valid) {
    showError(invalid);
    email.focus();
    return;
  }
  button.disabled = true;
  email.readOnly = true;
  try {
    const response = await fetch("/api/beta/signup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: email.value, src, pg_extra: form.elements.pg_extra.value, turnstileToken }),
    });
    const result = await response.json();
    if (result.error === "invalid_email") {
      showError(invalid);
    } else if (result.error === "challenge_failed") {
      error.textContent = widget === undefined
        ? "Verification is required. Refresh the page to try again."
        : "Verification failed. Please try again.";
    } else if (result.error === "rate_limited") {
      showError("Too many signups. Try again in an hour.");
    } else if (result.mailed === false) {
      showError("We could not send the confirmation email right now. Try again in a few minutes.");
    } else if (response.ok && result.ok) {
      document.querySelector("#signup").hidden = true;
      notice.hidden = true;
      const thanks = document.querySelector("#thanks");
      thanks.hidden = false;
      thanks.querySelector("h2").focus();
    } else {
      throw new Error();
    }
  } catch {
    showError("We couldn't save your signup. Please try again.");
  } finally {
    email.readOnly = false;
    if (widget !== undefined && !document.querySelector("#signup").hidden) {
      turnstileToken = undefined;
      turnstile.reset(widget);
    } else {
      button.disabled = false;
    }
  }
});
