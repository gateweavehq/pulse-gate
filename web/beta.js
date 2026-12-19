const params = new URLSearchParams(location.search);
// Links use ?src=. ?source= is accepted too, because some shared links used it.
const source = params.get("src") || params.get("source") || "direct";
const src = ["daily", "devto", "reel", "linkedin", "github", "direct"].includes(source) ? source : "other";
const form = document.querySelector("form");
const email = form.elements.email;
const button = form.querySelector("button");
const error = document.querySelector("#error");
const emailHint = document.querySelector("#email-hint");
const verification = document.querySelector("#verification");
const counter = document.querySelector("#seats");
const notice = document.querySelector("#notice");

// A place number from the server or the confirmation redirect: a positive whole number, or nothing.
function placeNumber(value) {
  const text = String(value ?? "");
  return /^[1-9][0-9]{0,5}$/.test(text) ? text : "";
}

function showNotice(title, message) {
  notice.querySelector("h2").textContent = title;
  notice.querySelector("p").textContent = message;
  notice.hidden = false;
  notice.focus();
}

if (params.has("confirmed")) {
  if (params.get("confirmed") === "1") {
    document.querySelector("#signup").hidden = true;
    const place = placeNumber(params.get("place"));
    showNotice("Email confirmed", (place ? `Your place is ${place}. ` : "") + (params.get("seat") === "0"
      ? "You're on the reserve list."
      : "You're on the list for a founding seat."));
    document.querySelector("#demo").hidden = false;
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
let checking = true;
let rejectedEmail = false;
const pendingCheck = "Complete the human check to continue.";
const checkUnavailable = "Verification could not load. Refresh the page to try again.";

function updateForm() {
  // Native email validity also allows local@host. The signup endpoint needs a dotted domain.
  const valid = !rejectedEmail && email.validity.valid && /^[^@\s]+@[^@\s.]+(?:\.[^@\s.]+)+$/.test(email.value);
  const invalid = !valid && Boolean(email.value);
  email.setAttribute("aria-invalid", String(invalid));
  emailHint.textContent = valid ? "" : invalid ? "Enter a valid email address." : "Enter your email address.";
  button.disabled = email.readOnly || checking || !valid;
}

function checkStatus(message, token) {
  turnstileToken = token;
  checking = Boolean(message);
  verification.textContent = message;
  updateForm();
}

function renderChallenge(sitekey) {
  checkStatus(pendingCheck);
  const container = document.querySelector("#challenge");
  const script = document.createElement("script");
  script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
  script.onerror = () => checkStatus(checkUnavailable);
  script.onload = () => {
    container.hidden = false;
    try {
      widget = turnstile.render(container, {
        sitekey,
        action: "beta-signup",
        language: "en",
        size: container.clientWidth < 300 ? "compact" : "normal",
        callback(token) {
          if (token) checkStatus("", token);
          else checkStatus(pendingCheck);
        },
        "expired-callback"() { checkStatus("Verification expired. Complete the human check again."); },
        "timeout-callback"() { checkStatus("Verification timed out. Complete the human check again."); },
        "error-callback"() { checkStatus("Verification failed. Please try again."); },
      });
    } catch {
      checkStatus(checkUnavailable);
    }
  };
  document.head.append(script);
}

async function showSeats() {
  checkStatus("Checking availability…");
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
  checkStatus("");
}
showSeats();

email.addEventListener("input", () => {
  rejectedEmail = false;
  error.textContent = "";
  updateForm();
});
email.addEventListener("blur", updateForm);
form.addEventListener("submit", async event => {
  event.preventDefault();
  updateForm();
  if (button.disabled) return;
  error.textContent = "";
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
      rejectedEmail = true;
    } else if (result.error === "challenge_failed") {
      checkStatus(widget === undefined
        ? "Verification is required. Refresh the page to try again."
        : "Verification failed. Please try again.");
    } else if (result.error === "rate_limited") {
      error.textContent = "Too many signups. Try again in an hour.";
    } else if (response.ok && result.ok && result.interest) {
      document.querySelector("#signup").hidden = true;
      showNotice("Interest list", "Seats and reserves are full. We saved your email. If we add seats, we will write to you first, in signup order. If not, we delete it after 90 days.");
    } else if (result.mailed === false) {
      error.textContent = "We could not send the confirmation email right now. Try again in a few minutes.";
    } else if (response.ok && result.ok) {
      document.querySelector("#signup").hidden = true;
      notice.hidden = true;
      const thanks = document.querySelector("#thanks");
      const place = placeNumber(result.place);
      thanks.querySelector("#place").textContent = place
        ? `Your place is ${place}${result.seat === false ? ", on the reserve list" : ""}. Confirm within 48 hours to keep it.`
        : "Confirm within 48 hours to keep your place.";
      thanks.hidden = false;
      thanks.querySelector("h2").focus();
    } else {
      throw new Error();
    }
  } catch {
    error.textContent = "We couldn't save your signup. Please try again.";
  } finally {
    email.readOnly = false;
    if (widget !== undefined && !document.querySelector("#signup").hidden) {
      checkStatus(verification.textContent || pendingCheck);
      try {
        turnstile.reset(widget);
      } catch {
        checkStatus(checkUnavailable);
      }
    } else {
      updateForm();
    }
  }
});
