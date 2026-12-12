const byId = id => document.getElementById(id);
const credentialStorageKey = "pulsegate.staging.credential";
const buttons = ["enroll", "begin", "approve", "reject", "redeem", "again", "replace", "enable-alerts", "disable-alerts"].map(byId);
const messages = {
  unauthorized: "Check your staging access key.",
  enroll_passkey_first: "This passkey is no longer registered here. Register a passkey to continue.",
  enrollment_expired: "Registration expired. Register the passkey again.",
  approval_unavailable: "This action is no longer available. Review a new test action.",
  receipt_refused: "The approval expired, was already used, or could not be verified.",
  passkey_refused: "The device passkey could not be registered.",
  passkey_or_approval_refused: "The device could not verify this approval.",
};
const proposalId = location.hash.match(/^#approve=([A-Za-z0-9_-]{8,64})$/)?.[1];
let reviewed;
let credentialId = readCredential();
let proposal;
let token;
let countdown;
let busy = false;
let leaving = false;
let offline = navigator.onLine === false || document.documentElement.hasAttribute("data-offline");

function updateConnection() {
  byId("offline").hidden = !offline;
  updateControls();
}

window.addEventListener("offline", () => {
  offline = true;
  updateConnection();
});
window.addEventListener("online", () => {
  if (offline) location.reload();
});

// The online event does not fire when the device stayed connected and only PulseGate was unreachable, so an
// offline shell checks the network itself and reloads as soon as the live page answers.
async function retryLive() {
  if (!offline) return;
  try {
    const response = await fetch("/staging/", { method: "HEAD", cache: "no-store" });
    if (response.ok) location.reload();
  } catch {
    // Still offline.
  }
}
setInterval(retryLive, 5000);
window.addEventListener("focus", retryLive);
window.addEventListener("pageshow", retryLive);

// A notification can reuse this window and change only the fragment. Never keep showing the previous request:
// load the new one from scratch.
window.addEventListener("hashchange", () => {
  leaving = true;
  // Hide the whole page: a review or begin call still in flight may write the old request back into it.
  document.documentElement.hidden = true;
  byId("review").hidden = true;
  updateControls();
  location.reload();
});

if (window.isSecureContext && navigator.serviceWorker) {
  navigator.serviceWorker.register("/staging/sw.js").catch(() => {
    // Online approval is still available if the shell cannot be installed.
  });
}

const ua = navigator.userAgent;
const ios = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
if (ios && /Version\/[\d.]+.*Safari\//.test(ua) && !/(CriOS|FxiOS|EdgiOS|OPiOS)/.test(ua) &&
    !navigator.standalone && !window.matchMedia("(display-mode: standalone)").matches) {
  const hint = byId("install-hint");
  hint.hidden = false;
  byId("dismiss-hint").addEventListener("click", () => {
    hint.hidden = true;
    byId("access-key").focus();
  });
}

const supportsAlerts = "PushManager" in window && window.Notification && navigator.serviceWorker &&
  (!ios || navigator.standalone || window.matchMedia("(display-mode: standalone)").matches);
let subscription;

async function restoreAlerts() {
  if (!supportsAlerts || Notification.permission !== "granted") return;
  const registration = await navigator.serviceWorker.getRegistration();
  if (!registration?.active) return;
  const { pushManager } = registration;
  const existing = await pushManager.getSubscription();
  if (existing) {
    await api("push/subscribe", { endpoint: existing.endpoint });
    subscription = existing;
  }
}

handle("enable-alerts", async () => {
  if (await Notification.requestPermission() !== "granted") {
    announce("Approval alerts need notification permission.");
    return;
  }
  const response = await fetch("/staging/api/push/key");
  if (!response.ok) throw new Error("Approval alerts are unavailable.");
  const { publicKey } = await response.json();
  const applicationServerKey = Uint8Array.from(atob(publicKey.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
  const { pushManager } = await navigator.serviceWorker.ready;
  const sub = await pushManager.getSubscription() || await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
  await api("push/subscribe", { endpoint: sub.endpoint });
  subscription = sub;
});

handle("disable-alerts", async () => {
  await api("push/unsubscribe", { endpoint: subscription.endpoint });
  await subscription.unsubscribe();
  subscription = undefined;
});

function announce(message) {
  const status = byId("status");
  status.textContent = message;
  status.focus();
}

function readCredential() {
  try {
    return localStorage.getItem(credentialStorageKey) ?? undefined;
  } catch {
    return undefined;
  }
}

function rememberCredential(id) {
  const priorId = credentialId;
  credentialId = id;
  try {
    if (id) localStorage.setItem(credentialStorageKey, id);
    else if (localStorage.getItem(credentialStorageKey) === priorId) localStorage.removeItem(credentialStorageKey);
  } catch {
    // Registration still works for the current page when browser storage is unavailable.
  }
}

async function api(endpoint, body) {
  if (offline) throw new Error("Offline, cannot approve.");
  let response, result;
  try {
    response = await fetch("/staging/api/" + endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + byId("access-key").value },
      body: JSON.stringify(body),
    });
    result = await response.json();
  } catch {
    throw new Error("Could not reach staging. Check your connection and try again.");
  }
  if (offline) throw new Error("Offline, cannot approve.");
  if (!response.ok) {
    if (result.error === "approval_unavailable") proposal = undefined;
    if (result.error === "receipt_refused") token = undefined;
    if (result.error === "unauthorized") {
      byId("access").hidden = false;
      byId("review").hidden = true;
      byId("enrollment").hidden = true;
      reviewed = proposal = token = undefined;
      clearInterval(countdown);
    }
    if (result.error === "enroll_passkey_first") {
      byId("enrollment").hidden = false;
      rememberCredential(undefined);
      proposal = token = undefined;
      byId("review").hidden = true;
    }
    throw new Error(messages[result.error] ?? "Staging is unavailable. Try again.");
  }
  return result;
}

function updateControls() {
  byId("alerts").hidden = !supportsAlerts || Notification.permission === "denied" || !credentialId || !byId("access").hidden;
  byId("enable-alerts").hidden = Boolean(subscription);
  byId("alerts-on").hidden = byId("disable-alerts").hidden = !subscription;
  const pending = proposalId ? reviewed?.status === "pending" : Boolean(proposal);
  buttons.forEach(button => { button.disabled = busy || offline || leaving; });
  for (const id of ["approve", "reject"]) {
    byId(id).hidden = !pending || leaving;
    byId(id).disabled = busy || offline || leaving || !credentialId || !pending;
  }
  byId("redeem").hidden = Boolean(proposalId) || !token;
  byId("again").hidden = Boolean(proposalId) || byId("review").hidden || pending || Boolean(token);
  byId("replace").hidden = !credentialId || !pending || byId("review").hidden;
}

function handle(id, callback, eventName = "click") {
  byId(id).addEventListener(eventName, async event => {
    event.preventDefault();
    if (busy || offline) return;
    busy = true;
    updateControls();
    try {
      await callback();
    } catch (error) {
      const alertControl = id === "enable-alerts" || id === "disable-alerts";
      if (!alertControl && (credentialId || proposalId) && byId("enrollment").hidden) {
        byId("access").hidden = false;
      }
      const message = !alertControl && error.name === "NotAllowedError" ? "Passkey request cancelled or timed out."
        : error.message;
      announce(message);
    } finally {
      busy = false;
      updateControls();
    }
  });
}

byId("visibility").addEventListener("click", () => {
  const key = byId("access-key");
  key.type = key.type === "password" ? "text" : "password";
  const label = key.type === "password" ? "Show" : "Hide";
  byId("visibility").textContent = label;
  byId("visibility").setAttribute("aria-label", label + " access key");
});

async function enroll() {
  if (!window.PublicKeyCredential?.parseCreationOptionsFromJSON || !PublicKeyCredential.parseRequestOptionsFromJSON) {
    throw new Error("Open this page in a current browser with passkey support.");
  }
  const { id, options } = await api("enroll/start", {});
  const passkey = await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options) });
  const enrollment = await api("enroll/finish", { id, response: passkey.toJSON() });
  rememberCredential(enrollment.credentialId);
  byId("enrollment").hidden = true;
  proposal = token = undefined;
  byId("review").hidden = true;
  await begin();
}
handle("enroll", enroll);
handle("replace", enroll);

function updateExpiry() {
  const seconds = Math.max(0, Math.ceil((reviewed.expiresAt - Date.now()) / 1000));
  byId("expiry").textContent = seconds ? "Expires in " + Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0") : "";
  if (!seconds) {
    clearInterval(countdown);
    reviewed.status = "expired";
    byId("enrollment").hidden = true;
    updateControls();
    announce("Expired");
  }
}

async function review() {
  reviewed = await api("proposal", { id: proposalId });
  clearInterval(countdown);
  const { currency, amountMinor, recipient } = reviewed.args;
  const amount = new Intl.NumberFormat("en-IE", { style: "currency", currency }).format(amountMinor / 100);
  byId("summary").textContent = reviewed.summary;
  byId("consequences").textContent = amount + " will be sent to " + recipient + ". Test only — no money moves.";
  byId("details").textContent = reviewed.tool + "\n" + JSON.stringify(reviewed.args, null, 2);
  byId("access").hidden = true;
  byId("review").hidden = false;
  byId("enrollment").hidden = Boolean(credentialId) || reviewed.status !== "pending";
  byId("expiry").textContent = "";
  if (reviewed.status === "pending") {
    byId("status").textContent = "";
    if (!credentialId) byId("enroll").disabled = false;
    byId(credentialId ? "summary" : "enroll").focus();
    countdown = setInterval(updateExpiry, 1000);
    updateExpiry();
  } else {
    const outcomes = {
      approved: "Approved — the agent receives a single-use receipt.",
      rejected: "Rejected",
      expired: "Expired",
      redeemed: "The agent ran the simulated action.",
    };
    announce(outcomes[reviewed.status] ?? "Proposal " + reviewed.status + ".");
  }
}

async function begin() {
  if (proposalId) return review();
  if (!credentialId) {
    byId("access").hidden = true;
    byId("enrollment").hidden = false;
    byId("status").textContent = "";
    byId("enroll").disabled = false;
    byId("enroll").focus();
    return;
  }
  proposal = await api("approval/start", { credentialId });
  token = undefined;
  byId("access").hidden = true;
  byId("enrollment").hidden = true;
  byId("arguments").hidden = true;
  byId("summary").textContent = proposal.summary;
  byId("consequences").textContent = "€4,900.00 will be sent to vendor@gateweave.com. Test only — no money moves.";
  byId("review").hidden = false;
  byId("status").textContent = "";
  byId("summary").focus();
}

handle("access", async () => {
  await begin();
  if (credentialId) await restoreAlerts().catch(() => {});
}, "submit");
handle("again", begin);
handle("approve", async () => {
  if (!globalThis.PublicKeyCredential?.parseRequestOptionsFromJSON) {
    throw new Error("Open this page in a current browser with passkey support.");
  }
  if (proposalId) await startLinked();
  const passkey = await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(proposal.options) });
  ({ token } = await api("approval/finish", { id: proposal.id, response: passkey.toJSON() }));
  proposal = undefined;
  if (proposalId) return review();
  announce("Approved — the single-use receipt is ready.");
});

handle("reject", async () => {
  if (proposalId) await startLinked();
  await api("approval/reject", { id: proposal.id });
  proposal = token = undefined;
  if (proposalId) return review();
  announce("Rejected. The test action did not run.");
});

handle("redeem", async () => {
  await api("redeem", { token });
  token = undefined;
  announce("Approval redeemed. The test action ran in simulation.");
});

if (credentialId) {
  byId("status").textContent = "Passkey remembered on this browser. Enter your staging access key to continue.";
}
updateConnection();

async function startLinked() {
  if (!proposal || proposal.expiresAt <= Date.now()) {
    const started = Date.now();
    proposal = await api("approval/start", { credentialId, proposalId });
    proposal.expiresAt = Math.min(started + 120000, reviewed.expiresAt);
  }
}

if (proposalId) {
  byId("redeem").hidden = true;
  byId("intro").textContent = "Review the agent’s simulated payment. The agent can run it once after passkey approval.";
}
