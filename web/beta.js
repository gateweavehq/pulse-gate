const params = new URLSearchParams(location.search);
const source = params.get("src") || "direct";
const src = ["daily", "devto", "reel", "linkedin", "github", "direct"].includes(source) ? source : "other";
const form = document.querySelector("form");
const email = form.elements.email;
const button = form.querySelector("button");
const error = document.querySelector("#error");
const counter = document.querySelector("#seats");
const notice = document.querySelector("#notice");

function showNotice(title, message) {
  notice.querySelector("h2").textContent = title;
  notice.querySelector("p").textContent = message;
  notice.hidden = false;
  notice.focus();
}

if (params.has("confirmed")) {
  if (params.get("confirmed") === "1") {
    document.querySelector("#signup").hidden = true;
    showNotice("Email confirmed", params.get("seat") === "0"
      ? "You're on the reserve list."
      : "You're on the list for a founding seat.");
  } else {
    showNotice("This confirmation link is not valid or has expired.", "Sign up again to get a new one.");
  }
} else if (params.has("left")) {
  if (params.get("left") === "1") {
    showNotice("You have left the beta list.", "Your email address is deleted.");
  } else {
    showNotice("This leave link is not valid.", "Email privacy@gateweave.com and we will remove you.");
  }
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
    const { taken, seats, reserves, seatsFull, reservesFull, challenge } = await response.json();
    document.querySelector("#cohort").textContent = seats;
    document.querySelector("#seat-limit").textContent = seats;
    document.querySelector("#reserve-limit").textContent = reserves;
    if (reservesFull) {
      counter.textContent = "Seats and reserves are full.";
      button.textContent = "Join the interest list";
      document.querySelector("#mail-info").textContent = "No confirmation email. We delete your email after 90 days.";
    } else if (seatsFull) {
      counter.textContent = `All ${seats} founding seats are taken. There are ${reserves} reserve places.`;
      button.textContent = "Join the reserve list";
    } else {
      counter.textContent = `${taken} of ${seats} founding seats taken`;
    }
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
    } else if (response.ok && result.ok && result.interest) {
      document.querySelector("#signup").hidden = true;
      showNotice("Interest list", "Seats and reserves are full. We saved your email. If we add seats, we will write to you first, in signup order. If not, we delete it after 90 days.");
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
