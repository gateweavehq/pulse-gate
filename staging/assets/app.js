const byId = id => document.getElementById(id);
const credentialStorageKey = "pulsegate.staging.credential";
const buttons = ["practice", "show-invite", "enroll", "begin", "approve", "reject", "redeem", "again", "signin", "remembered", "signout", "alert-switch", "undo"].map(byId);
const messages = {
  invalid_rule: "Check the amounts and action.",
  too_many_rules: "Revoke an existing rule before adding another.",
  step_up_required: "Confirm with your passkey to change automatic approvals",
  unauthorized: "Sign in to continue.",
  invalid_push_keys: "The browser supplied invalid approval alert keys.",
  invite_refused: "This invite is unavailable. Request a new invite.",
  enroll_passkey_first: "Sign in with a passkey registered to this account.",
  enrollment_expired: "Registration expired. Register the passkey again.",
  presence_expired: "Your live check expired. Run it again on your computer, then approve here.",
  presence_required: "Step 1: run the live check on your computer. Step 2: approve here.",
  approval_unavailable: "This action is no longer available. Review a new test action.",
  receipt_expired: "This receipt expired",
  receipt_refused: "This receipt was already used or could not be verified.",
  passkey_refused: "The device passkey could not be registered.",
  passkey_or_approval_refused: "The device could not verify this approval.",
};
let invite = location.hash.startsWith("#invite=") ? new URLSearchParams(location.hash.slice(1)).get("invite") : null;
if (invite !== null) history.replaceState(history.state, "", location.pathname + location.search);
let keyPathEnabled = false;
let signedIn = false;
const linkedId = () => location.hash.match(/^#approve=([A-Za-z0-9_-]{8,64})$/)?.[1];
let proposalId = linkedId();
let reviewed;
let waiting = [];
let credentialId = readCredential();
let proposal;
let linkedChallengePending = false;
let preparing;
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

// A notification may reuse this window. Route immediately, except during a ceremony or account change.
window.addEventListener("hashchange", () => {
  if (signedIn && !busy && !offline && !location.hash.startsWith("#invite=")) return route();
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
if (ios && !navigator.standalone && !window.matchMedia("(display-mode: standalone)").matches) {
  const hint = byId("install-hint");
  hint.hidden = false;
  byId("dismiss-hint").addEventListener("click", () => {
    hint.hidden = true;
    byId("alert-switch").focus();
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

handle("alert-switch", async () => {
  if (subscription) {
    await api("push/unsubscribe", { endpoint: subscription.endpoint });
    await subscription.unsubscribe();
    subscription = undefined;
    return;
  }
  if (await Notification.requestPermission() !== "granted") {
    announce("Approval alerts need notification permission.", true);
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

function announce(message, error = false) {
  const status = byId(editing ? "sheet-status" : "status");
  status.setAttribute("role", error ? "alert" : "status");
  status.textContent = message;
  if (!editing) status.focus();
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

const accountHint = "The live check was done under a different sign-in. Do the check again with the account signed in here.";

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
    if (["approval_unavailable", "presence_expired", "presence_required"].includes(result.error)) proposal = undefined;
    if (["presence_expired", "presence_required"].includes(result.error) && reviewed?.status === "pending") {
      // The server is the authority on the window: a check that ran out between two polls
      // must flip the panel now, not whenever the next poll happens to land.
      reviewed = { ...reviewed, presenceReady: false, presenceExpired: result.error === "presence_expired" };
      updateControls();
    }
    if (result.error === "receipt_refused" || result.error === "receipt_expired") token = undefined;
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
    const message = result.error === "presence_required" && result.waitingFor ? accountHint
      : result.error === "invalid_rule" && result.detail ? result.detail : messages[result.error];
    throw Object.assign(new Error(message ?? "Staging is unavailable. Try again."), { code: result.error });
  }
  return result;
}

function presenceState(item) {
  if (!item?.requirePresence || item.status !== "pending") return undefined;
  if (item.presenceReady) return "done";
  if (item.presenceExpired) return "expired";
  return "needed";
}

const presenceText = {
  needed: "Step 1 of 2: on your computer, open PulseGate and press Start check. Step 2 of 2: approve here.",
  expired: "The live check expired. Step 1 of 2: on your computer, open PulseGate and press Start check again. Step 2 of 2: approve here.",
  done: "Live check done. Step 2 of 2: approve here.",
};

function syncPresence() {
  const state = proposalId ? presenceState(reviewed) : undefined;
  const panel = byId("presence-panel");
  panel.hidden = !state;
  if (!state) {
    // A hidden element is still read as the description, so both go.
    byId("approve").removeAttribute("aria-describedby");
    byId("presence-steps").textContent = "";
    return;
  }
  const text = presenceText[state];
  if (byId("presence-steps").textContent !== text) byId("presence-steps").textContent = text;
  byId("approve").setAttribute("aria-describedby", "presence-steps");
}

function updateControls() {
  const denied = supportsAlerts && Notification.permission === "denied";
  byId("alerts").hidden = !signedIn && (!credentialId || !byId("account").hidden || !byId("access").hidden);
  byId("alert-switch").setAttribute("aria-checked", String(Boolean(subscription)));
  byId("alert-info").textContent = !supportsAlerts ? "Unavailable in this browser or mode." :
    denied ? "Notifications blocked. Allow them in browser settings." :
    subscription ? "On · Notify me about new requests" : "Off · Turn on alerts";
  const pending = proposalId ? reviewed?.status === "pending" : Boolean(proposal);
  validateRule();
  buttons.forEach(button => { button.disabled = busy || offline || leaving; });
  if (!supportsAlerts || denied) byId("alert-switch").disabled = true;
  for (const id of ["approve", "reject"]) {
    byId(id).hidden = !pending || leaving;
    byId(id).disabled = busy || offline || leaving || !credentialId || !pending;
  }
  if (proposalId && presenceState(reviewed) && presenceState(reviewed) !== "done") {
    byId("approve").disabled = true;
    byId("typed-approve").disabled = true;
  }
  syncPresence();
  if (proposalId && reviewed?.tool === "data.delete" &&
      (!reviewed.args?.resource || byId("delete-target").value.trim() !== reviewed.args.resource)) {
    byId("approve").disabled = true;
  }
  approval.sync();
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

let retryControl;
byId("retry-passkey").addEventListener("click", () => {
  if (!retryControl || busy) return;
  const control = byId(retryControl);
  hideBrowserRecovery();
  if (retryControl === "approve" && (!proposalId || needsHold(reviewed))) {
    announce("Hold the approval button to try again.");
    control.focus();
  } else control.click();
});

function showBrowserRecovery(control) {
  retryControl = control;
  byId("retry-passkey").hidden = !control;
  const recovery = byId("passkey-recovery");
  if (!recovery || (proposalId && reviewed && reviewed.status !== "pending")) return;
  const link = byId("approval-recovery-url");
  byId("passkey-recovery-detail").textContent = invite
    ? "Open the original invitation from your message in that browser."
    : "If you opened this page inside another app, use its Open in browser option." +
      (linkedChallengePending ? " If the first prompt is still active, wait for it to expire. If the approval expires first, ask the agent for a new request." : "");
  const showLink = Boolean(location.origin);
  byId("approval-recovery-link").hidden = !showLink;
  if (showLink) link.value = location.origin + "/" + (proposalId ? "#approve=" + proposalId : "");
  recovery.hidden = false;
}

byId("copy-approval-link")?.addEventListener("click", async () => {
  if (leaving) return;
  const link = byId("approval-recovery-url");
  try {
    await navigator.clipboard.writeText(link.value);
    announce("Approval link copied. Paste it into the browser with your passkey.");
  } catch {
    // Embedded browsers can block Clipboard API access. Keep the link selectable.
    announce("Select and copy the approval link, then paste it into your browser.", true);
    link.focus();
    link.select();
  }
});

function handle(id, callback, eventName = "click") {
  const run = async (event, typed) => {
    if ((id === "approve" || id === "reject") && (byId(id).hidden || byId(id).disabled)) return;
    event.preventDefault();
    if (busy || offline || leaving) return;
    const passkeyControl = ["signin", "remembered", "enrollment", "approve"].includes(id);
    if (passkeyControl) hideBrowserRecovery();
    busy = true;
    updateControls();
    try {
      await callback(typed);
    } catch (error) {
      if (passkeyControl && (typeof error.code !== "string" ||
          error.code === "passkey_refused" || error.code === "passkey_or_approval_refused")) {
        showBrowserRecovery(!signedIn && !credentialId && id === "approve" ? "signin" : id === "enrollment" ? "enroll" : id);
        announce(error.name === "NotAllowedError" ? "The passkey request did not complete." : error.message, true);
      } else {
        announce(error.message, true);
      }
    } finally {
      busy = false;
      updateControls();
      if (reloadPending) reloadWhenIdle();
    }
  };
  if (id === "approve") return window.approvalGesture(byId(id), run, prepareApproval, holdAgain);
  byId(id).addEventListener(eventName, run);
}

byId("visibility").addEventListener("click", () => {
  const key = byId("access-key");
  key.type = key.type === "password" ? "text" : "password";
  const label = key.type === "password" ? "Show" : "Hide";
  byId("visibility").textContent = label;
  byId("visibility").setAttribute("aria-label", label + " access key");
});

function showAccess() {
  byId("tabs").hidden = byId("inbox").hidden = !signedIn;
  byId("welcome").hidden = signedIn;
  byId("passkey-info").textContent = credentialId ? "Signed in with a passkey on this device." : "Sign in with your passkey to approve on this device.";
  if (!signedIn) {
    navigation++;
    if (!byId("snack").hidden) dismissSnack();
    byId("rules").replaceChildren();
    byId("rule-count").textContent = "";
    byId("live-examples").replaceChildren();
    byId("always-list").replaceChildren();
    byId("guide-consent").textContent = "";
    byId("decisions").replaceChildren();
    byId("requests").replaceChildren();
    byId("badge").hidden = true;
    byId("empty").hidden = true;
    byId("skeleton").hidden = false;
    for (const panel of Object.values(panels)) byId(panel).hidden = true;
    if (editing) closeEditor();
    subscription = undefined;
    waiting = [];
    pendingLoaded = false;
    decisions = [];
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

// Pending and history expose the action summary, without the proposal arguments.
function keyFact({ summary }) {
  const text = summary.replace(/ \(test only\)$/, "");
  for (const pattern of [
    /^(?:Send|Refund) (€[\d,.]+) /,
    /^Delete (.+) in \S+$/,
    /^Deploy (.+) to production$/,
    /^Email .+ to ([\d,]+ recipients?)$/,
    /^Grant (.+)$/,
    /^Run "(.+)" in .+$/,
  ]) {
    const match = text.match(pattern);
    if (match) return match[1];
  }
  return text;
}

function renderInbox() {
  const count = waiting.length;
  byId("badge").textContent = String(count);
  byId("badge").hidden = !count;
  byId("waiting").textContent = count ? count + (count === 1 ? " request waiting" : " requests waiting") : "";
  byId("empty").hidden = Boolean(count);
  byId("choose").hidden = !count || Boolean(proposalId) || !byId("review").hidden;
  byId("practice").hidden = Boolean(count || !credentialId || !byId("review").hidden);
  const focused = document.activeElement;
  let restore;
  byId("requests").replaceChildren(...waiting.map(row => {
    const button = document.createElement("button");
    button.id = "card-" + row.id;
    if (focused?.id === button.id) restore = button;
    if (row.id === proposalId) button.setAttribute("aria-current", "true");
    const risk = element("span", riskLabel(row.risk));
    risk.className = "risk " + row.risk;
    const agent = element("span", row.agentName || "An agent");
    agent.className = "agent";
    const bar = document.createElement("progress");
    bar.max = 300000;
    bar.value = Math.max(0, row.expiresAt - Date.now());
    bar.setAttribute("aria-hidden", "true");
    button.append(agent, risk, element("span", row.title), element("strong", keyFact(row)),
      bar, element("small", minutesLeft(row.expiresAt) + " min left"));
    button.addEventListener("click", () => {
      if (busy || offline || leaving) return;
      const hash = "#approve=" + row.id;
      if (proposalId) history.replaceState(history.state, "", hash);
      else history.pushState({ fromFeed: true }, "", hash);
      void route();
    });
    return button;
  }));
  restore?.focus({ preventScroll: true });
}

function removeReviewed() {
  if (!signedIn) return;
  pendingVersion++;
  byId("skeleton").hidden = true;
  waiting = waiting.filter(row => row.id !== proposalId && row.expiresAt > Date.now());
  updateBadge(waiting.length);
  renderInbox();
}

function backToFeed() {
  if (busy) return;
  if (signedIn) history.back();
  else location.hash = "#requests";
}

byId("back").addEventListener("click", backToFeed);
window.addEventListener("keydown", event => {
  if (event.key === "Escape" && !byId("review").hidden) backToFeed();
});

let dismissTimer;
let undoRule;
function dismissSnack() {
  byId("snack").hidden = true;
  undoRule = undefined;
  window.clearTimeout(dismissTimer);
}
byId("dismiss").addEventListener("click", dismissSnack);

function snack(message, rule) {
  dismissSnack();
  undoRule = rule;
  byId("undo").hidden = !rule;
  byId("snack").hidden = false;
  byId("notice").textContent = message;
  dismissTimer = window.setTimeout(dismissSnack, 4000);
}

function vibrate() {
  try {
    navigator.vibrate?.(10);
  } catch {
    // Haptics are optional.
  }
}

function finishDecision(approved) {
  if (leaving) return;
  clearInterval(countdown);
  reviewed.status = approved ? "approved" : "rejected";
  updateControls();
  if (!signedIn) return review();
  const fact = keyFact(reviewed);
  const action = reviewed.title === "Send a payment" ? "Send " + fact : reviewed.title;
  removeReviewed();
  history.replaceState(null, "", "#requests");
  void route();
  snack(approved ? "Approved · " + action : "Rejected");
}

const euros = minor => "€" + (minor / 100).toFixed(2);

const kinds = new Map([
  ["payments.send", "Payments"],
  ["payments.refund", "Refunds"],
  ["email.send", "Single-recipient emails"],
]);
const editor = byId("rule-form");
// The site build supplies consentText from shared/consent.cjs.
let paymentCeiling;

function renderGuide({ maxPayment, paymentLabels, rows, requested }) {
  paymentCeiling = maxPayment / 100;
  byId("maximum").max = String(paymentCeiling);
  const payments = paymentLabels.map((label, index) => index ? label.toLowerCase() : label).join(" and ");
  const examples = [`${payments} of €${paymentCeiling} or more`];
  const list = byId("always-list");
  list.replaceChildren();
  for (const { label, live } of rows) {
    if (live) examples.push(label);
    const row = element("li", label);
    const badge = element("span", live ? "Passkey + live check" : "Passkey");
    badge.className = live ? "chip high" : "chip";
    row.append(badge);
    list.append(row);
  }
  if (requested.live) examples.push(requested.label);
  byId("live-examples").replaceChildren(...examples.map(text => element("li", text)));
}


function ruleState(rule, label) {
  if (!rule) return "Off: asks you every time";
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
  if (rule?.valid) {
    const used = rule.usedCount ?? rule.usedMinor;
    const limit = rule.dailyLimitMinor;
    const meter = element("div", "");
    meter.className = "usage-track";
    meter.setAttribute("role", "meter");
    meter.setAttribute("aria-label", label + " daily usage");
    meter.setAttribute("aria-valuemin", "0");
    meter.setAttribute("aria-valuemax", String(limit));
    meter.setAttribute("aria-valuenow", String(Math.min(used, limit)));
    meter.setAttribute("aria-valuetext", state.textContent);
    const bar = element("div", "");
    bar.className = used > limit * .8 ? "usage amber" : "usage";
    bar.style.width = Math.min(100, used / limit * 100) + "%";
    meter.append(bar);
    state.append(meter);
  }
  item.append(element("strong", label), state);
  if (rule?.agentId) item.append(element("small", "Only for agent " + rule.agentId));
  const actions = element("div", "");
  actions.className = "rule-actions";
  if (kinds.has(action)) {
    actions.append(ruleButton(rule ? "Edit" : "Turn on", () => openEditor(action, rule)));
  }
  if (rule) {
    const off = ruleButton("Turn off", async () => {
      const version = navigation;
      off.disabled = true;
      try {
        await api("policy", { revoke: rule.id });
        if (version !== navigation) return;
        const previous = { action, dailyLimitMinor: rule.dailyLimitMinor };
        if (rule.agentId) previous.agentId = rule.agentId;
        if (rule.maxAmountMinor != null) previous.maxAmountMinor = rule.maxAmountMinor;
        snack(label + " rule turned off ·", previous);
        await loadRules();
      } catch (error) {
        off.disabled = false;
        announce(error.message, true);
      }
    });
    actions.append(off);
  }
  item.append(actions);
  return item;
}

async function loadRules() {
  const list = byId("rules");
  const version = navigation;
  try {
    const { rules, guide } = await api("policy?overview=1");
    if (version !== navigation || !signedIn) return;
    list.setAttribute("role", "list");
    renderGuide(guide);
    const count = rules.filter(rule => rule.valid).length;
    byId("rule-count").textContent = count + (count === 1 ? " rule on" : " rules on");
    list.replaceChildren();
    for (const action of kinds.keys()) {
      list.append(ruleRow(action, rules.find(rule => rule.action === action && !rule.agentId)));
    }
    for (const rule of rules) {
      if (rule.agentId || !kinds.has(rule.action)) list.append(ruleRow(rule.action, rule));
    }
  } catch {
    if (version !== navigation) return;
    byId("rule-count").textContent = "";
    byId("live-examples").replaceChildren();
    byId("always-list").replaceChildren(element("li", "Could not load requests that always ask you."));
    list.setAttribute("role", "alert");
    list.textContent = "Could not load automatic approvals.";
  }
}

function closeEditor() {
  editor.hidden = true;
  byId("sheet").close();
  editing = undefined;
}
byId("cancel-rule").addEventListener("click", closeEditor);

function openEditor(action, rule) {
  editing = { action };
  if (rule?.agentId) editing.agentId = rule.agentId;
  if (!byId("snack").hidden) dismissSnack();
  byId("sheet-title").textContent = kinds.get(action);
  byId("sheet-status").textContent = "";
  byId("status").textContent = "";
  editor.hidden = false;
  const email = action === "email.send";
  const max = byId("maximum");
  const daily = byId("daily");
  byId("per-request").hidden = max.disabled = email;
  byId("daily-label").textContent = email ? "Emails per day" : "Per day (€)";
  daily.min = daily.step = email ? "1" : "0.01";
  daily.max = email ? "50" : "500";
  daily.inputMode = email ? "numeric" : "decimal";
  byId("rule-help").textContent = email ? "1 to 50 emails a day, one recipient each" : `Up to €${paymentCeiling} per request, €500 a day`;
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
  byId("sheet").showModal();
}
byId("sheet").addEventListener("cancel", closeEditor);
byId("sheet").addEventListener("click", event => {
  if (event.target === byId("sheet")) closeEditor();
});

function validateRule() {
  if (!editing) return;
  const email = editing.action === "email.send";
  const max = byId("maximum").value;
  const daily = byId("daily").value;
  const money = (value, ceiling) => /^(?:\d+\.?\d{0,2}|\.\d{1,2})$/.test(value) && +value > 0 && +value <= ceiling;
  let message = "";
  if (email) {
    if (!/^\d+$/.test(daily) || +daily < 1 || +daily > 50) message = "Enter a whole number from 1 to 50.";
  } else if (!money(max, paymentCeiling)) message = `Enter €0.01 to €${paymentCeiling} per request.`;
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
  if (rule) await saveRule(rule);
}, "submit");

handle("undo", async () => {
  const rule = undoRule;
  dismissSnack();
  if (rule) await saveRule(rule);
});

async function saveRule(rule) {
  try {
    await api("policy", rule);
  } catch (error) {
    if (error.code !== "step_up_required") throw error;
    announce("Confirm with your passkey to change automatic approvals");
    await signin(Boolean(credentialId), true);
    await api("policy", rule);
  }
  closeEditor();
  byId("status").textContent = "";
  snack("Automatic approval saved.");
  await loadRules();
}

const filters = {
  All: () => true,
  You: row => row.decidedBy === "you",
  Automatic: row => row.decidedBy?.startsWith("Automatic:"),
  Rejected: row => row.status === "rejected",
  Expired: row => row.status === "expired",
};
let decisions = [];
let filter = "All";

function renderHistory() {
  const list = byId("decisions");
  list.replaceChildren();
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const groups = { Today: [], Yesterday: [], Earlier: [] };
  for (const row of decisions.filter(filters[filter])) {
    const group = row.decidedAt >= today ? "Today" : row.decidedAt >= yesterday ? "Yesterday" : "Earlier";
    groups[group].push(row);
  }
  for (const [name, rows] of Object.entries(groups)) {
    if (!rows.length) continue;
    list.append(element("li", name));
    for (const row of rows) {
      const item = element("li", "");
      item.className = "record";
      const chip = element("span", riskLabel(row.status));
      chip.className = "chip " + row.status;
      const when = new Date(row.decidedAt);
      const time = when.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
      item.append(element("strong", row.title), element("span", keyFact(row)), chip,
        element("small", name === "Earlier" ? when.toLocaleDateString() + " · " + time : time));
      if (filters.Automatic(row)) item.append(element("small", row.decidedBy));
      list.append(item);
    }
  }
  if (!list.children.length) list.append(element("li", "No decisions yet."));
}

async function loadHistory() {
  const list = byId("decisions");
  const version = navigation;
  try {
    const rows = await api("history");
    if (version !== navigation || !signedIn) return;
    list.setAttribute("role", "list");
    decisions = rows;
    renderHistory();
  } catch {
    if (version !== navigation) return;
    list.setAttribute("role", "alert");
    list.textContent = "Could not load recent decisions.";
  }
}

let navigation = 0;
let pendingVersion = 0;
let pendingLoaded = false;
let tab;
const panels = { requests: "workspace", rules: "preferences", history: "history", settings: "options" };

// Handle tab taps directly so matching element IDs do not scroll the page.
for (const name of Object.keys(panels)) {
  byId("tab-" + name).addEventListener("click", event => {
    if (event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    if (busy || offline || leaving) return;
    const hash = "#" + name;
    if (location.hash !== hash) history.pushState(null, "", hash);
    return route();
  });
}

async function refreshPending() {
  const version = ++pendingVersion;
  try {
    const rows = await api("pending", {});
    if (version !== pendingVersion || !signedIn) return;
    pendingLoaded = true;
    waiting = rows;
    updateBadge(rows.length);
    renderInbox();
  } catch (error) {
    if (version === pendingVersion) announce(error.message, true);
  } finally {
    if (version === pendingVersion) byId("skeleton").hidden = true;
  }
}

function focusRuleSection(id) {
  const target = byId(id);
  if (id === "live-guide") target.open = true;
  byId(id === "live-guide" ? "guide-title" : id).focus();
  target.scrollIntoView();
}

async function route() {
  const next = location.hash.slice(1);
  const section = ["automatic", "always", "live-guide"].includes(next);
  if (section && tab === "rules" && !byId("preferences").hidden) return focusRuleSection(next);
  const version = ++navigation;
  if (!byId("snack").hidden) dismissSnack();
  const id = linkedId();
  // A push can open a fresh window or replace a different tab. Give it a feed to go back to.
  if (id && !history.state?.fromFeed) {
    history.replaceState(null, "", "#requests");
    history.pushState({ fromFeed: true }, "", "#approve=" + id);
  }
  tab = section ? "rules" : Object.hasOwn(panels, next) ? next : "requests";
  for (const [name, panel] of Object.entries(panels)) {
    byId(panel).hidden = name !== tab;
    byId("tab-" + name).setAttribute("aria-current", name === tab ? "page" : "false");
  }
  if (editing) closeEditor();
  approval.configure(false);
  hideBrowserRecovery();
  byId("status").textContent = "";
  byId("review").hidden = true;
  if (countdown) clearInterval(countdown);
  reviewed = proposal = token = undefined;
  linkedChallengePending = false;
  preparing = undefined;
  proposalId = id;
  updateControls();
  window.scrollTo(0, 0);
  if (tab === "rules") {
    byId("guide-consent").textContent = consentText;
    byId("guide-summary").replaceChildren(...Array.from(byId("camera-summary").children, line => line.cloneNode(true)));
    await loadRules();
    if (section && version === navigation && signedIn) focusRuleSection(next);
    return;
  }
  if (tab === "history") {
    byId("filters").replaceChildren(...Object.keys(filters).map(name => {
      const button = ruleButton(name, () => {
        filter = name;
        for (const chip of byId("filters").children) chip.setAttribute("aria-pressed", String(button === chip));
        renderHistory();
      });
      button.setAttribute("aria-pressed", String(name === filter));
      return button;
    }));
    return loadHistory();
  }
  if (tab !== "requests") return;
  byId("inbox").hidden = false;
  if (pendingLoaded) renderInbox();
  // Fetch the full proposal immediately, independently of the feed.
  const refresh = refreshPending();
  if (id && credentialId) {
    try {
      await review();
    } catch (error) {
      if (version === navigation) announce(error.message, true);
    }
    updateControls();
  }
  await refresh;
}

let polling = false;
async function openPending() {
  await route();
  if (signedIn && tab !== "requests") await refreshPending();
  if (!signedIn) return;
  await restoreAlerts().catch(() => {});
  updateControls();
  if (polling) return;
  polling = true;
  const reviewing = () => signedIn && !busy && !offline && !document.hidden && tab === "requests"
    && !byId("review").hidden && proposalId && reviewed?.status === "pending";
  setInterval(() => {
    if (!signedIn || busy || offline || document.hidden || tab !== "requests") return;
    if (byId("review").hidden) return refreshPending();
    if (reviewing()) return pollReview();
  }, 15000);
  // The computer-to-phone handoff cannot wait a quarter minute: while the check is
  // outstanding the page asks every few seconds, and it asks again the moment the
  // approver comes back to the tab.
  setInterval(() => {
    if (!reviewing()) return;
    const state = presenceState(reviewed);
    if (state === "needed" || state === "expired") return pollReview();
  }, 3000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && reviewing()) void pollReview();
  });
  window.addEventListener("focus", () => {
    if (reviewing()) void pollReview();
  });
}

// Guard native button activation even when a drag ends inside its starting target.
let press;
window.addEventListener("pointerdown", event => { press = event; }, true);
window.addEventListener("pointermove", event => {
  if (press && press.pointerId === event.pointerId &&
      Math.hypot(event.clientX - press.clientX, event.clientY - press.clientY) > 12) press = null;
}, true);
window.addEventListener("click", event => {
  if (press === null && event.detail) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
}, true);

function gesture(node, direction, callback) {
  let start;
  node.addEventListener("pointerdown", event => {
    if (busy || offline || event.isPrimary === false) return;
    if (direction === "right" && (event.clientX > 28 || byId("review").hidden)) return;
    if (direction === "pull" && (window.scrollY > 0 || node.scrollTop > 0)) return;
    start = event;
  });
  node.addEventListener("pointercancel", () => {
    start = undefined;
    byId("spinner").hidden = true;
  });
  node.addEventListener("pointermove", event => {
    if (!start || event.pointerId !== start.pointerId) return;
    const x = event.clientX - start.clientX;
    const y = event.clientY - start.clientY;
    const vertical = y > Math.abs(x);
    if (direction === "pull") byId("spinner").hidden = !vertical || y < 18;
    if (direction === "right" ? x > 75 && x > Math.abs(y) : vertical && y > 70) {
      start = undefined;
      return callback();
    }
  });
  node.addEventListener("pointerup", () => {
    if (start) byId("spinner").hidden = true;
    start = undefined;
  });
}

gesture(window, "right", backToFeed);
gesture(byId("sheet"), "down", closeEditor);
for (const [id, refresh] of [["inbox", refreshPending], ["history", loadHistory]]) {
  const allowPull = () => { byId(id).className = window.scrollY > 0 ? "" : "pullable"; };
  allowPull();
  window.addEventListener("scroll", allowPull, { passive: true });
  gesture(byId(id), "pull", async () => {
    await refresh();
    byId("spinner").hidden = true;
  });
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

byId("invite-visibility").addEventListener("click", () => {
  const field = byId("invite");
  field.type = field.type === "password" ? "text" : "password";
  const label = field.type === "password" ? "Show" : "Hide";
  byId("invite-visibility").textContent = label;
  byId("invite-visibility").setAttribute("aria-label", label + " invite");
});
byId("invite").addEventListener("input", () => {
  byId("status").textContent = "";
  hideBrowserRecovery();
});

async function enroll() {
  const value = byId("invite").value.trim();
  invite = value.includes("#invite=") ? new URLSearchParams(value.split("#")[1]).get("invite") : value;
  if (!invite) return announce("Enter an invite code or link.", true);
  requirePasskey("create");
  const { id, options } = await api("enroll/start", { invite });
  const passkey = await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options) });
  const enrollment = await api("enroll/finish", { invite, id, response: passkey.toJSON() });
  await enterAccount(enrollment.credentialId);
}
handle("enrollment", enroll, "submit");

function updateExpiry() {
  const seconds = Math.max(0, Math.ceil((reviewed.expiresAt - Date.now()) / 1000));
  byId("expiry").textContent = seconds ? "Expires in " + Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0") : "";
  if (!seconds) {
    clearInterval(countdown);
    reviewed.status = "expired";
    approval.configure(false);
    removeReviewed();
    hideBrowserRecovery();
    byId("enrollment").hidden = true;
    updateControls();
    announce("Expired", true);
  }
}

// Catalog amounts are positive integer cents, capped at €10,000.
function amountWords(minor) {
  const units = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
  const tens = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
  function words(n) {
    if (n < 20) return units[n];
    if (n < 100) return tens[Math.floor(n / 10)] + (n % 10 ? "-" + units[n % 10] : "");
    const scale = n < 1000 ? 100 : 1000;
    return words(Math.floor(n / scale)) + (scale === 100 ? " hundred" : " thousand") +
      (n % scale ? " " + words(n % scale) : "");
  }
  const euros = Math.floor(minor / 100);
  const cents = minor % 100;
  return words(euros) + (euros === 1 ? " euro" : " euros") +
    (cents ? " and " + words(cents) + (cents === 1 ? " cent" : " cents") : "");
}

const irreversible = new Set(["data.delete", "email.send", "payments.refund"]);

function needsHold(item) {
  return irreversible.has(item.tool) || item.risk === "critical" || item.requirePresence ||
    item.args?.amountMinor >= item.maxPayment;
}

function reviewReason({ tool, args, requirePresence, maxPayment, automaticLimit }) {
  if (tool === "data.delete") return "Deleting data always asks you";
  if (args?.amountMinor >= maxPayment) {
    return (args.amountMinor === maxPayment ? "At" : "Over") + " €" + maxPayment / 100 + ": PulseGate asks for a live check";
  }
  if (args?.amountMinor > automaticLimit) {
    return "Over your €" + automaticLimit / 100 + " automatic limit";
  }
  if (tool === "deploy.production") return "Production deployments always ask you";
  if (tool === "access.grant") return "Granting access always asks you";
  if (tool === "shell.command") return "Running a command requires your approval";
  if (tool === "email.send" && args?.recipientsCount > 1) return "Emailing multiple recipients always asks you";
  return requirePresence ? "This action requires a live check" : "No automatic approval applied to this request";
}

function consequenceText(item) {
  return (irreversible.has(item.tool) ? "This cannot be undone. " : "") +
    (item.consequence || "").replace("This deletion cannot be undone. ", "") +
    (item.waitingFor ? " " + accountHint : item.requirePresence && !item.presenceReady ? " A live check on your computer comes first." : "");
}

function reviewAction(item) {
  const amount = item.args?.amountMinor;
  const deletion = item.tool === "data.delete";
  byId("title").textContent = item.summary.replace(/ \(test only\)$/, "");
  byId("amount-words").textContent = amount ? amountWords(amount) : "";
  byId("first-payment").hidden = !item.firstPayment;
  byId("requester").textContent = item.agentName ? "Agent: " + item.agentName : "Agent name unavailable";
  byId("reason").hidden = false;
  byId("reason").textContent = item.reason ? "Reason: " + item.reason : "The agent gave no reason.";
  byId("why").textContent = reviewReason(item);
  byId("consequences").textContent = consequenceText(item);
  byId("delete-confirm").hidden = !deletion;
  byId("delete-target").value = "";
  byId("delete-label").textContent = deletion ? "Type " + item.args?.resource + " to confirm deletion" : "";
  byId("approve").className = deletion ? "approve destructive" : "approve";
  approval.configure(needsHold(item), amount, deletion ? item.args?.resource : undefined, item.args?.currency);
}

byId("delete-target").addEventListener("input", () => {
  updateControls();
  approval.validate();
});

async function review() {
  const version = navigation;
  const result = await api("proposal", { id: proposalId });
  if (version !== navigation || leaving) return;
  reviewed = result;
  byId("arguments").hidden = false;
  byId("arguments").open = false;
  byId("choose").hidden = true;
  if (reviewed.status !== "pending") removeReviewed();
  clearInterval(countdown);
  reviewAction(reviewed);
  byId("risk").textContent = riskLabel(reviewed.risk);
  byId("risk").className = "risk " + reviewed.risk;
  byId("facts").replaceChildren(...reviewed.facts.flatMap(([label, value]) => [element("dt", label), element("dd", value)]));
  byId("summary").textContent = reviewed.summary;
  byId("camera-consent").hidden = !reviewed.requirePresence;
  byId("camera-details").open = false;
  byId("consent-text").textContent = consentText;
  byId("details").textContent = reviewed.title + "\n" + JSON.stringify(reviewed.args, null, 2);
  byId("settings").hidden = byId("access").hidden = true;
  byId("review").hidden = false;
  byId("practice").hidden = true;
  byId("enrollment").hidden = !invite;
  byId("expiry").textContent = "";
  if (reviewed.status === "pending") {
    byId("status").textContent = "";
    byId("title").focus();
    if (!signedIn) showBrowserRecovery();
    countdown = setInterval(updateExpiry, 1000);
    updateExpiry();
  } else {
    showOutcome();
  }
}

async function pollReview() {
  const current = reviewed;
  const result = await api("proposal", { id: proposalId }).catch(() => null);
  if (busy || leaving || current !== reviewed || current.status !== "pending") return;
  if (!result) return;
  if (result.status === "pending") {
    if (result.presenceReady !== current.presenceReady || result.presenceExpired !== current.presenceExpired || Boolean(result.waitingFor) !== Boolean(current.waitingFor)) {
      reviewed = { ...current, presenceReady: result.presenceReady, presenceExpired: result.presenceExpired, waitingFor: result.waitingFor };
      // Only the guidance line and the controls follow the flip: re-rendering the review
      // would wipe a half-typed deletion target or an armed hold.
      byId("consequences").textContent = consequenceText(reviewed);
      updateControls();
    }
    return;
  }
  reviewed = { ...current, ...result };
  proposal = undefined;
  clearInterval(countdown);
  removeReviewed();
  showOutcome();
  updateControls();
}

function showOutcome() {
  approval.configure(false);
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
  if (signedIn && location.hash !== "#practice") history.pushState(null, "", "#practice");
  approval.configure(true, 490000);
  byId("approve").className = "approve";
  byId("delete-confirm").hidden = byId("first-payment").hidden = byId("camera-consent").hidden = true;
  byId("amount-words").textContent = amountWords(490000);
  byId("why").textContent = "Practice approval for a payment over €100";
  byId("facts").replaceChildren(element("dt", "Recipient"), element("dd", "vendor@gateweave.com"));
  byId("expiry").textContent = "";
  byId("reason").hidden = true;
  byId("risk").className = "risk high";
  byId("arguments").hidden = true;
  byId("requester").textContent = "Practice request (not from an agent)";
  byId("title").textContent = proposal.summary;
  byId("risk").textContent = "High";
  byId("summary").textContent = proposal.summary;
  byId("consequences").textContent = "€4,900.00 will be sent to vendor@gateweave.com. Test only. No money moves.";
  byId("review").hidden = false;
  byId("status").textContent = "";
  byId("title").focus();
}

handle("access", async () => {
  await begin();
  if (credentialId) {
    byId("account").hidden = byId("welcome").hidden = true;
    byId("workspace").hidden = byId("options").hidden = false;
    byId("profile").hidden = true;
  }
  if (credentialId) await restoreAlerts().catch(() => {});
}, "submit");
handle("practice", begin);
handle("again", begin);
const approval = handle("approve", async typed => {
  requirePasskey("get");
  if (proposalId) {
    if (needsHold(reviewed)) {
      if (!proposal || proposal.expiresAt <= Date.now()) {
        if (typed) {
          return announce("The passkey request expired. Select Approve again when ready.", true);
        }
        return holdAgain();
      }
    } else await startLinked();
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
  vibrate();
  if (proposalId) return finishDecision(true);
  announce("Approved. The single-use receipt is ready.");
});

handle("reject", async () => {
  if (proposalId && reviewed?.requirePresence) await api("approval/reject", { proposalId });
  else {
    if (proposalId) await startLinked();
    await api("approval/reject", { id: proposal.id });
  }
  linkedChallengePending = false;
  proposal = token = undefined;
  vibrate();
  if (proposalId) return finishDecision(false);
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
if (!offline) loadSession().catch(() => announce("Could not load staging access. Reload to try again.", true));
updateConnection();

// Fetch only the challenge during a hold. Never resume WebAuthn from a promise.
function holdAgain() {
  announce("The passkey request isn’t ready yet. Hold again to approve.", true);
}

function prepareApproval() {
  if (!proposalId || proposal?.expiresAt > Date.now()) return;
  const version = navigation;
  return startLinked().then(() => version === navigation && proposal?.expiresAt > Date.now(), error => {
    if (version === navigation && reviewed?.status === "pending") announce(error.message, true);
    return false;
  });
}

async function startLinked() {
  if (proposal && proposal.expiresAt > Date.now()) return;
  if (preparing) return preparing;
  const version = navigation;
  const started = Date.now();
  preparing = api("approval/start", { credentialId, proposalId }).then(result => {
    if (version !== navigation || reviewed?.status !== "pending") return;
    proposal = result;
    proposal.expiresAt = Math.min(result.expiresAt ?? started + 120000, reviewed.expiresAt);
  }).finally(() => {
    if (version === navigation) preparing = undefined;
  });
  return preparing;
}
