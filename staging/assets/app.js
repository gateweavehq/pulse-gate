const byId = id => document.getElementById(id);
const credentialStorageKey = "pulsegate.staging.credential";
const buttons = ["practice", "show-invite", "enroll", "begin", "approve", "reject", "redeem", "again", "signin", "remembered", "signout", "enable-alerts", "disable-alerts"].map(byId);
const messages = {
  invalid_rule: "Check the amounts and action.",
  too_many_rules: "Revoke an existing rule before adding another.",
  step_up_required: "Confirm with your passkey to change automatic approvals",
  unauthorized: "Sign in to continue.",
  invalid_push_keys: "The browser supplied invalid approval alert keys.",
  invite_refused: "This invite is unavailable. Request a new invite.",
  enroll_passkey_first: "Sign in with a passkey registered to this account.",
  enrollment_expired: "Registration expired. Register the passkey again.",
  approval_unavailable: "This action is no longer available. Review a new test action.",
  receipt_refused: "The approval expired, was already used, or could not be verified.",
  passkey_refused: "The device passkey could not be registered.",
  passkey_or_approval_refused: "The device could not verify this approval.",
};
let invite = location.hash.startsWith("#invite=") ? new URLSearchParams(location.hash.slice(1)).get("invite") : null;
if (invite !== null) history.replaceState(history.state, "", location.pathname + location.search);
let keyPathEnabled = false;
let signedIn = false;
const proposalId = location.hash.match(/^#approve=([A-Za-z0-9_-]{8,64})$/)?.[1];
const explainer = byId("intro").textContent;
let reviewed;
let waiting = [];
let credentialId = readCredential();
let proposal;
let linkedChallengePending = false;
let token;
let countdown;
let busy = false;
let editing;
let leaving = false;
let offline = navigator.onLine === false || document.documentElement.hasAttribute("data-offline");

let reloadPending = false;
function reloadWhenIdle() {
  reloadPending = busy;
  if (!busy) location.reload();
}

function updateConnection() {
  byId("offline").hidden = !offline;
  updateControls();
}

window.addEventListener("offline", () => {
  offline = true;
  updateConnection();
});
window.addEventListener("online", () => {
  if (offline) reloadWhenIdle();
});

// The online event does not fire when the device stayed connected and only PulseGate was unreachable, so an
// offline shell checks the network itself and reloads as soon as the live page answers.
async function retryLive() {
  if (!offline) return;
  try {
    const response = await fetch("/", { method: "HEAD", cache: "no-store" });
    if (response.ok) reloadWhenIdle();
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
  reloadWhenIdle();
});

function watchUpdates(registration) {
  let nextWorker;
  byId("reload").addEventListener("click", () => nextWorker.postMessage({ type: "SKIP_WAITING" }));
  function offer(worker) {
    nextWorker = worker;
    byId("update").hidden = false;
  }
  function watchInstalling() {
    const worker = registration.installing;
    worker?.addEventListener("statechange", () => {
      if (worker.state === "installed" && navigator.serviceWorker.controller) offer(worker);
    });
  }
  if (registration.waiting) offer(registration.waiting);
  watchInstalling();
  registration.addEventListener("updatefound", watchInstalling);
}

if (window.isSecureContext && navigator.serviceWorker) {
  const service = navigator.serviceWorker;
  let controlled = Boolean(service.controller);
  service.addEventListener?.("controllerchange", () => {
    // clients.claim() also fires on the very first install.
    if (controlled) reloadWhenIdle();
    controlled = true;
  });
  service.register("/sw.js", { scope: "/" }).then(watchUpdates).catch(() => {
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
    byId("signin").focus();
  });
}

const supportsAlerts = "PushManager" in window && window.Notification && navigator.serviceWorker &&
  (!ios || navigator.standalone || window.matchMedia("(display-mode: standalone)").matches);
let subscription;

function registerAlerts(sub) {
  const keys = signedIn ? sub.toJSON?.().keys : undefined;
  return api("push/subscribe", { endpoint: sub.endpoint, keys });
}

async function restoreAlerts() {
  if (!supportsAlerts || Notification.permission !== "granted") return;
  const registration = await navigator.serviceWorker.getRegistration();
  if (!registration?.active) return;
  const { pushManager } = registration;
  const existing = await pushManager.getSubscription();
  if (existing) {
    await registerAlerts(existing);
    subscription = existing;
  }
}

handle("enable-alerts", async () => {
  if (await Notification.requestPermission() !== "granted") {
    announce("Approval alerts need notification permission.");
    return;
  }
  const response = await fetch("/api/push/key");
  if (!response.ok) throw new Error("Approval alerts are unavailable.");
  const { publicKey } = await response.json();
  const applicationServerKey = Uint8Array.from(atob(publicKey.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
  const { pushManager } = await navigator.serviceWorker.ready;
  const sub = await pushManager.getSubscription() || await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
  await registerAlerts(sub);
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
    response = await fetch("/api/" + endpoint, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", ...(keyPathEnabled && !signedIn && byId("access-key").value
        ? { authorization: "Bearer " + byId("access-key").value } : {}) },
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
      signedIn = false;
      showAccess();
      byId("review").hidden = true;
      reviewed = proposal = token = undefined;
      clearInterval(countdown);
    }
    if (result.error === "enroll_passkey_first") {
      rememberCredential(undefined);
      showAccess();
      proposal = token = undefined;
      byId("review").hidden = true;
    }
    const message = result.error === "invalid_rule" && result.detail ? result.detail : messages[result.error];
    throw Object.assign(new Error(message ?? "Staging is unavailable. Try again."), { code: result.error });
  }
  return result;
}

function updateControls() {
  byId("alerts").hidden = !signedIn && (!credentialId || !byId("account").hidden || !byId("access").hidden);
  byId("alerts-off").hidden = Boolean(subscription);
  byId("enable-alerts").hidden = Boolean(subscription);
  byId("alerts-on").hidden = byId("disable-alerts").hidden = !subscription;
  const pending = proposalId ? reviewed?.status === "pending" : Boolean(proposal);
  validateRule();
  buttons.forEach(button => { button.disabled = busy || offline || leaving; });
  if (!supportsAlerts || Notification.permission === "denied") byId("enable-alerts").disabled = true;
  for (const id of ["approve", "reject"]) {
    byId(id).hidden = !pending || leaving;
    byId(id).disabled = busy || offline || leaving || !credentialId || !pending;
  }
  byId("redeem").hidden = Boolean(proposalId) || !token;
  byId("again").hidden = Boolean(proposalId) || byId("review").hidden || pending || Boolean(token);
}

class PasskeyUnavailable extends Error {}

function requirePasskey(method) {
  const credential = globalThis.PublicKeyCredential;
  if (typeof navigator.credentials?.[method] !== "function" ||
      typeof credential?.parseRequestOptionsFromJSON !== "function" ||
      (method === "create" && typeof credential.parseCreationOptionsFromJSON !== "function")) {
    throw new PasskeyUnavailable("Open this page in a current browser with passkey support.");
  }
}

function hideBrowserRecovery() {
  const recovery = byId("passkey-recovery");
  if (recovery) recovery.hidden = true;
}

function showBrowserRecovery() {
  const recovery = byId("passkey-recovery");
  if (!recovery || (proposalId && reviewed && reviewed.status !== "pending")) return;
  const link = byId("approval-recovery-url");
  byId("passkey-recovery-detail").textContent = invite
    ? "Open the original invitation from your message in that browser."
    : "If you opened this page inside another app, use its Open in browser option." +
      (linkedChallengePending ? " If the first prompt is still active, wait for it to expire. If the approval expires first, ask the agent for a new request." : "");
  const showLink = Boolean(proposalId);
  byId("approval-recovery-link").hidden = !showLink;
  if (showLink) link.value = location.origin + "/#approve=" + proposalId;
  recovery.hidden = false;
}

byId("copy-approval-link")?.addEventListener("click", async () => {
  if (!proposalId || leaving) return;
  const link = byId("approval-recovery-url");
  try {
    await navigator.clipboard.writeText(link.value);
    announce("Approval link copied. Paste it into the browser with your passkey.");
  } catch {
    // Embedded browsers can block Clipboard API access. Keep the link selectable.
    byId("status").textContent = "Select and copy the approval link, then paste it into your browser.";
    link.focus();
    link.select();
  }
});

function handle(id, callback, eventName = "click") {
  byId(id).addEventListener(eventName, async event => {
    event.preventDefault();
    if (busy || offline || leaving) return;
    const passkeyControl = ["signin", "remembered", "enroll", "approve"].includes(id);
    if (passkeyControl) hideBrowserRecovery();
    busy = true;
    updateControls();
    try {
      await callback();
    } catch (error) {
      if (passkeyControl && (error instanceof PasskeyUnavailable || error.name === "NotAllowedError")) {
        showBrowserRecovery();
        announce(error instanceof PasskeyUnavailable ? error.message : "The passkey request did not complete.");
      } else {
        announce(error.message);
      }
    } finally {
      busy = false;
      updateControls();
      if (reloadPending) reloadWhenIdle();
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

function showAccess() {
  byId("preferences").hidden = !signedIn;
  byId("intro").textContent = signedIn ? "Your passkey lets the agent run the approved action once." : explainer;
  byId("intro").hidden = signedIn && !proposalId;
  byId("choose").hidden = true;
  if (!signedIn) {
    byId("waiting").hidden = byId("inbox").hidden = true;
    subscription = undefined;
  }
  byId("practice").hidden = true;
  byId("account").hidden = signedIn && Boolean(credentialId);
  byId("remembered").hidden = !credentialId;
  byId("enrollment").hidden = !invite;
  byId("invite").value = invite || "";
  byId("show-invite").hidden = Boolean(invite);
  byId("settings").hidden = byId("access").hidden = signedIn || !keyPathEnabled;
  byId("signout").hidden = !signedIn;
}

function minutesLeft(expiresAt) {
  return Math.max(0, Math.ceil((expiresAt - Date.now()) / 60000));
}

function riskLabel(risk) {
  return risk.charAt(0).toUpperCase() + risk.slice(1);
}

function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

async function updateBadge(count) {
  try {
    if (count) await navigator.setAppBadge?.(count);
    else await navigator.clearAppBadge?.();
  } catch {
    // Badge permissions must not block review.
  }
}

function renderInbox() {
  byId("waiting").hidden = !proposalId || !waiting.some(row => row.id !== proposalId);
  byId("waiting").textContent = "Waiting requests (" + waiting.length + ")";
  byId("inbox").hidden = !waiting.length;
  byId("requests").replaceChildren(...waiting.map(row => {
    const button = document.createElement("button");
    if (row.id === proposalId) button.setAttribute("aria-current", "true");
    const risk = element("span", riskLabel(row.risk));
    risk.className = "risk";
    button.append(element("strong", row.title), element("span", row.summary), risk,
      element("span", minutesLeft(row.expiresAt) + " min left"));
    button.addEventListener("click", () => {
      if (!busy && !offline && !leaving) location.hash = "#approve=" + row.id;
    });
    return button;
  }));
}

function removeReviewed() {
  if (!signedIn || !waiting.length) return;
  waiting = waiting.filter(row => row.id !== proposalId && row.expiresAt > Date.now());
  updateBadge(waiting.length);
  renderInbox();
}

window.addEventListener("keydown", event => {
  if (event.key === "Escape" && !busy && !byId("review").hidden && waiting.length > 1) {
    location.hash = "#pending";
  }
});

const euros = minor => "€" + (minor / 100).toFixed(2);

const kinds = new Map([
  ["payments.send", "Payments"],
  ["payments.refund", "Refunds"],
  ["email.send", "Single-recipient emails"],
]);
const editor = byId("rule-form");

function ruleState(rule, label) {
  if (!rule) return "Off: always asks you";
  if (!rule.valid) {
    const problem = rule.problem || "Check the limits";
    return "Needs fixing: " + problem[0].toLowerCase() + problem.slice(1);
  }
  if (rule.action === "email.send") {
    return `Up to ${rule.dailyLimitMinor} ${rule.dailyLimitMinor === 1 ? "email" : "emails"} a day: ${rule.usedCount} sent today`;
  }
  return `${label} up to ${euros(rule.maxAmountMinor)} each, at most ${euros(rule.dailyLimitMinor)} a day: ${euros(rule.usedMinor)} used today`;
}

function ruleButton(text, callback) {
  const button = element("button", text);
  button.type = "button";
  button.addEventListener("click", () => {
    if (!busy && !offline && !leaving) return callback();
  });
  return button;
}

function ruleRow(action, rule) {
  const label = rule?.label ?? kinds.get(action) ?? "Unsupported rule";
  const item = element("li", "");
  const state = element("div", ruleState(rule, label));
  if (rule && !rule.valid) state.className = "rule-warning";
  item.append(element("strong", label), state);
  if (rule?.agentId) item.append(element("small", "Only for agent " + rule.agentId));
  const actions = element("div", "");
  actions.className = "rule-actions";
  if (kinds.has(action)) {
    actions.append(ruleButton(rule ? "Edit" : "Turn on", () => openEditor(item, action, rule)));
  }
  if (rule) {
    const off = ruleButton("Turn off", async () => {
      off.disabled = true;
      try {
        await api("policy", { revoke: rule.id });
        await loadRules();
      } catch (error) {
        off.disabled = false;
        announce(error.message);
      }
    });
    actions.append(off);
  }
  item.append(actions);
  return item;
}

async function loadRules() {
  const list = byId("rules");
  try {
    const rules = await api("policy");
    closeEditor();
    list.replaceChildren();
    for (const action of kinds.keys()) {
      list.append(ruleRow(action, rules.find(rule => rule.action === action && !rule.agentId)));
    }
    for (const rule of rules) {
      if (rule.agentId || !kinds.has(rule.action)) list.append(ruleRow(rule.action, rule));
    }
  } catch {
    closeEditor();
    list.textContent = "Could not load automatic approvals.";
  }
}

function closeEditor() {
  editor.hidden = true;
  if (editing) byId("preferences").append(editor);
  editing = undefined;
}
byId("cancel-rule").addEventListener("click", closeEditor);

function openEditor(item, action, rule) {
  editing = { action };
  if (rule?.agentId) editing.agentId = rule.agentId;
  item.append(editor);
  editor.hidden = false;
  const email = action === "email.send";
  const max = byId("maximum");
  const daily = byId("daily");
  byId("per-request").hidden = max.disabled = email;
  byId("daily-label").textContent = email ? "Emails per day" : "Per day (€)";
  daily.min = daily.step = email ? "1" : "0.01";
  daily.max = email ? "50" : "500";
  daily.inputMode = email ? "numeric" : "decimal";
  byId("rule-help").textContent = email ? "1 to 50 emails a day, one recipient each" : "Up to €100 per request, €500 a day";
  max.value = rule?.maxAmountMinor == null ? "" : String(rule.maxAmountMinor / 100);
  daily.value = rule?.dailyLimitMinor == null ? "" : String(rule.dailyLimitMinor / (email ? 1 : 100));
  const presets = byId("presets");
  presets.replaceChildren();
  const choices = email ? [["5", "", "5"], ["20", "", "20"], ["50", "", "50"]] :
    [["Small", "10", "50"], ["Medium", "30", "100"]];
  for (const [name, each, total] of choices) {
    presets.append(ruleButton(name, () => {
      max.value = each;
      daily.value = total;
      validateRule();
    }));
  }
  if (!email) presets.append(ruleButton("Custom", () => {
    max.focus();
    max.select();
  }));
  if (!rule) {
    max.value = email ? "" : "10";
    daily.value = email ? "5" : "50";
  }
  validateRule();
}

function validateRule() {
  if (!editing) return;
  const email = editing.action === "email.send";
  const max = byId("maximum").value;
  const daily = byId("daily").value;
  const money = (value, ceiling) => /^(?:\d+\.?\d{0,2}|\.\d{1,2})$/.test(value) && +value > 0 && +value <= ceiling;
  let message = "";
  if (email) {
    if (!/^\d+$/.test(daily) || +daily < 1 || +daily > 50) message = "Enter a whole number from 1 to 50.";
  } else if (!money(max, 100)) message = "Enter €0.01 to €100 per request.";
  else if (!money(daily, 500)) message = "Enter €0.01 to €500 per day.";
  else if (+daily < +max) message = "Daily limit must be at least the per-request limit.";
  byId("rule-error").textContent = message;
  byId("rule-error").hidden = !message;
  byId("save-rule").disabled = Boolean(message) || busy || offline || leaving;
  if (message) return;
  const rule = { ...editing };
  if (!email) rule.maxAmountMinor = Math.round(Number(max) * 100);
  rule.dailyLimitMinor = email ? Number(daily) : Math.round(Number(daily) * 100);
  return rule;
}
editor.addEventListener("input", validateRule);

handle("rule-form", async () => {
  const rule = validateRule();
  if (!rule) return;
  try {
    await api("policy", rule);
  } catch (error) {
    if (error.code !== "step_up_required") throw error;
    announce("Confirm with your passkey to change automatic approvals");
    await signin(Boolean(credentialId), true);
    await api("policy", rule);
  }
  announce("Automatic approval saved.");
  await loadRules();
}, "submit");

byId("history").addEventListener("toggle", async () => {
  if (!signedIn || !byId("history").open) return;
  const list = byId("decisions");
  try {
    const decisions = await api("history");
    list.replaceChildren();
    if (!decisions.length) list.append(element("li", "No decisions yet."));
    for (const d of decisions) {
      const item = element("li", "");
      item.append(element("strong", d.title), element("span", d.summary),
        element("small", [d.status, d.decidedBy, d.agentId, new Date(d.decidedAt).toLocaleString()].filter(Boolean).join(" · ")));
      list.append(item);
    }
  } catch {
    list.textContent = "Could not load recent decisions.";
  }
});

async function openPending() {
  try {
    waiting = await api("pending", {});
  } catch (error) {
    // Never fall back to the practice request when the inbox cannot load.
    announce(error.message);
    return;
  }
  updateBadge(waiting.length);
  if (!proposalId && waiting.length === 1) {
    location.hash = "#approve=" + waiting[0].id;
    reloadWhenIdle();
    return;
  }
  byId("status").textContent = "";
  if (waiting.length) renderInbox();
  if (proposalId && credentialId) {
    await review();
  } else if (waiting.length) {
    byId("choose").hidden = false;
  } else if (!proposalId) {
    if (location.hash === "#pending") history.replaceState(null, "", location.pathname);
    byId("status").textContent = "No requests waiting. You'll get a notification when an agent asks.";
    byId("practice").hidden = !credentialId;
  }
  if (signedIn) void loadRules();
  await restoreAlerts().catch(() => {});
}

async function enterAccount(id) {
  invite = null;
  rememberCredential(id);
  signedIn = true;
  showAccess();
  await openPending();
}

async function signin(remembered, refreshing = false) {
  requirePasskey("get");
  const { id, options } = await api("session/start", remembered ? { credentialId } : {});
  const passkey = await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options) });
  const result = await api("session/finish", { id, response: passkey.toJSON() });
  if (refreshing) return rememberCredential(result.credentialId);
  await enterAccount(result.credentialId);
}
handle("signin", () => signin(false));
handle("remembered", () => signin(true));
handle("signout", async () => {
  await api("session/end", {});
  updateBadge(0);
  reloadWhenIdle();
});

byId("show-invite").addEventListener("click", () => {
  byId("enrollment").hidden = false;
  byId("show-invite").setAttribute("aria-expanded", "true");
  byId("invite").focus();
});

async function enroll() {
  const value = byId("invite").value.trim();
  invite = value.includes("#invite=") ? new URLSearchParams(value.split("#")[1]).get("invite") : value;
  if (!invite) return announce("Enter an invite code or link.");
  requirePasskey("create");
  const { id, options } = await api("enroll/start", { invite });
  const passkey = await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options) });
  const enrollment = await api("enroll/finish", { invite, id, response: passkey.toJSON() });
  await enterAccount(enrollment.credentialId);
}
handle("enroll", enroll);

function updateExpiry() {
  const seconds = Math.max(0, Math.ceil((reviewed.expiresAt - Date.now()) / 1000));
  byId("expiry").textContent = seconds ? "Expires in " + Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0") : "";
  if (!seconds) {
    clearInterval(countdown);
    reviewed.status = "expired";
    removeReviewed();
    hideBrowserRecovery();
    byId("enrollment").hidden = true;
    updateControls();
    announce("Expired");
  }
}

async function review() {
  reviewed = await api("proposal", { id: proposalId });
  if (reviewed.status !== "pending") removeReviewed();
  clearInterval(countdown);
  byId("requester").textContent = (reviewed.agentName || "An agent") + " wants to:";
  byId("title").textContent = reviewed.title;
  byId("risk").textContent = riskLabel(reviewed.risk);
  byId("facts").replaceChildren(...reviewed.facts.flatMap(([label, value]) => [element("dt", label), element("dd", value)]));
  byId("summary").textContent = reviewed.summary;
  byId("consequences").textContent = reviewed.consequence;
  byId("reason").hidden = !reviewed.reason;
  byId("reason").textContent = reviewed.reason ? "Reason: " + reviewed.reason : "";
  byId("details").textContent = reviewed.title + "\n" + JSON.stringify(reviewed.args, null, 2);
  byId("settings").hidden = byId("access").hidden = true;
  byId("review").hidden = false;
  byId("enrollment").hidden = !invite;
  byId("expiry").textContent = "";
  if (reviewed.status === "pending") {
    byId("status").textContent = "";
    byId("title").focus();
    if (!signedIn) showBrowserRecovery();
    countdown = setInterval(updateExpiry, 1000);
    updateExpiry();
  } else {
    hideBrowserRecovery();
    byId("review").hidden = true;
    const remaining = minutesLeft(reviewed.receiptExpiresAt);
    const outcomes = {
      approved: remaining ? "Approved. " + (reviewed.agentName || "The agent") + " may run this once within " + remaining + " min." : "Approved. The receipt has expired.",
      rejected: "Rejected. The agent cannot run it.",
      expired: "Expired",
      redeemed: reviewed.tool === "shell.command" ? "Claude Code redeemed the approval." : "The agent ran the simulated action.",
    };
    announce(outcomes[reviewed.status] ?? "Proposal " + reviewed.status + ".");
  }
}

async function begin() {
  if (proposalId) return review();
  if (!credentialId) {
    showAccess();
    announce("Sign in with your passkey or open an approver invite.");
    return;
  }
  proposal = await api("approval/start", { credentialId });
  byId("practice").hidden = true;
  token = undefined;
  byId("settings").hidden = byId("access").hidden = true;
  byId("enrollment").hidden = true;
  byId("arguments").hidden = true;
  byId("requester").textContent = "Practice request (not from an agent)";
  byId("title").textContent = proposal.summary;
  byId("risk").textContent = "High";
  byId("summary").textContent = proposal.summary;
  byId("consequences").textContent = "€4,900.00 will be sent to vendor@gateweave.com. Test only — no money moves.";
  byId("review").hidden = false;
  byId("status").textContent = "";
  byId("title").focus();
}

handle("access", async () => {
  await begin();
  if (credentialId) byId("account").hidden = true;
  if (credentialId) await restoreAlerts().catch(() => {});
}, "submit");
handle("practice", begin);
handle("again", begin);
handle("approve", async () => {
  requirePasskey("get");
  if (proposalId) {
    await startLinked();
    linkedChallengePending = true;
  }
  let passkey;
  try {
    passkey = await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(proposal.options) });
  } catch (error) {
    if (proposalId && proposal && signedIn && error.name === "NotAllowedError") {
      // Release only this unused assertion. The original proposal remains pending.
      try {
        await api("approval/abandon", { id: proposal.id, proposalId });
        linkedChallengePending = false;
        proposal = undefined;
      } catch {
        // A failed handoff leaves the original challenge subject to its normal expiry.
      }
    }
    throw error;
  }
  ({ token } = await api("approval/finish", { id: proposal.id, response: passkey.toJSON() }));
  linkedChallengePending = false;
  proposal = undefined;
  if (proposalId) return review();
  announce("Approved — the single-use receipt is ready.");
});

handle("reject", async () => {
  if (proposalId) await startLinked();
  await api("approval/reject", { id: proposal.id });
  linkedChallengePending = false;
  proposal = token = undefined;
  if (proposalId) return review();
  announce("Rejected. The test action did not run.");
});

handle("redeem", async () => {
  await api("redeem", { token });
  token = undefined;
  announce("Approval redeemed. The test action ran in simulation.");
});

async function loadSession() {
  const response = await fetch("/api/session", { cache: "no-store" });
  if (!response.ok) throw new Error();
  const status = await response.json();
  keyPathEnabled = status.keyPathEnabled;
  signedIn = status.signedIn;
  showAccess();
  if (signedIn && !invite) await openPending();
  updateControls();
}
if (!offline) loadSession().catch(() => announce("Could not load staging access. Reload to try again."));
updateConnection();

async function startLinked() {
  if (!proposal || proposal.expiresAt <= Date.now()) {
    const started = Date.now();
    proposal = await api("approval/start", { credentialId, proposalId });
    proposal.expiresAt = Math.min(started + 120000, reviewed.expiresAt);
  }
}
