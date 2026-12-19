const manifest = document.querySelector?.('link[rel="manifest"]');
if (manifest && window.matchMedia("(prefers-color-scheme: dark)").matches) manifest.href = "/manifest-dark.webmanifest";
const byId = (id) => document.getElementById(id);
const credentialStorageKey = "pulsegate.staging.credential";
const buttons = [
  "practice",
  "show-invite",
  "enroll",
  "begin",
  "approve",
  "reject",
  "redeem",
  "again",
  "signin",
  "remembered",
  "signout",
  "alert-switch",
  "undo",
].map(byId);
let offset = 0;
const now = () => Date.now() + offset;
const clock = (time) => new Date(time).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const messages = {
  busy: "Too many attempts. Wait a minute and try again.",
  too_many_pending: "Too many requests are waiting. Review one first.",
  nonce_limit: "Too many live checks. Wait two minutes and try again.",
  push_unavailable: "Alerts are unavailable. Try again later.",
  invalid_endpoint: "This browser cannot receive alerts. Try another browser.",
  not_found: "Request not found. Go back and refresh the list.",
  request_too_large: "This request is too large. Ask the agent to shorten it.",
  action_not_allowed: "This request isn’t allowed. Ask the agent to change it.",
  presence_refused: "The live check failed. Try again on your computer.",
  staging_unavailable: "The service is having trouble. Try again later.",
  invalid_rule: "Check the amounts and action.",
  too_many_rules: "Turn off a rule before you add another.",
  step_up_required: "Confirm with your passkey to continue",
  invalid_label: "Enter a passkey name of 1 to 40 characters.",
  last_passkey: "You need at least one passkey",
  device_unavailable: "This device is no longer available.",
  unauthorized: "Sign in to continue.",
  invalid_push_keys: "We couldn’t set up alerts. Try another browser.",
  invite_refused: "This invite is unavailable. Request a new invite.",
  enroll_passkey_first: "Sign in with a passkey registered to this account.",
  enrollment_expired: "Registration expired. Register the passkey again.",
  presence_expired: "Your live check expired. Run it again on your computer, then approve here.",
  presence_required: "Run the live check on your computer, then approve here.",
  approval_unavailable: "This request is no longer available. Check History.",
  sign_in_required: "Sign in to review this request.",
  receipt_expired: "This approval expired. Try another practice request.",
  receipt_refused: "We couldn’t use this approval. Try another practice request.",
  passkey_refused: "We couldn’t save your passkey. Try again.",
  passkey_or_approval_refused: "We couldn’t verify your passkey. Try again.",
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

function activeWork() {
  return (
    editing || reviewed?.status === "pending" || proposal || token || byId("invite").value || byId("access-key").value
  );
}
function reloadWhenIdle() {
  if (activeWork() || busy) {
    offline = navigator.onLine === false;
    updateConnection();
    byId("update").hidden = false;
    return;
  }
  location.reload();
}

function updateConnection() {
  byId("offline").hidden = !offline;
  if (offline)
    byId("offline").textContent = signedIn
      ? "You’re offline. Showing the last data we loaded. Reconnect to make changes."
      : "You’re offline. Reconnect to sign in.";
  updateControls();
}

window.addEventListener("offline", () => {
  offline = true;
  updateConnection();
});
window.addEventListener("online", () => {
  if (offline && signedIn) {
    offline = false;
    updateConnection();
    if (reviewed?.status === "pending") void pollReview();
    else if (!busy && !activeWork()) void route();
  } else if (offline) reloadWhenIdle();
});

// The online event does not fire when the device stayed connected and only PulseGate was unreachable, so an
// offline shell checks the network itself and reloads as soon as the live page answers.
async function retryLive() {
  if (!offline || navigator.onLine === false) return;
  try {
    const response = await fetch("/", { method: "HEAD", cache: "no-store" });
    if (response.ok) {
      if (signedIn) {
        offline = false;
        updateConnection();
      } else reloadWhenIdle();
    }
  } catch {
    // Still offline.
  }
}
setInterval(retryLive, 5000);
window.addEventListener("focus", retryLive);
window.addEventListener("pageshow", (event) => {
  // Native fragment scrolling can run after routing, jumping to the list
  // inside Rules instead of its page heading.
  if (!event?.persisted && /^#(requests|rules|settings|history)$/.test(location.hash)) {
    window.requestAnimationFrame?.(() => window.scrollTo(0, 0));
  }
  return retryLive();
});

// A notification may reuse this window. Route immediately, except during a ceremony or account change.
window.addEventListener("hashchange", () => {
  if (busy) {
    if (proposalId && ["", "#pending", "#requests"].includes(location.hash)) history.go(1);
    else if (proposalId) history.replaceState({ fromFeed: true }, "", `#approve=${proposalId}`);
    else if (tab) history.replaceState(history.state, "", "#" + tab);
    return;
  }
  if (editing && values() !== initialValues && !window.confirm("Discard your changes?")) {
    history.pushState(null, "", "#rules");
    return;
  }
  if (signedIn && dirtyReview() && !confirmDiscard()) {
    history.pushState({ fromFeed: true }, "", "#approve=" + proposalId);
    return;
  }
  if (signedIn && !location.hash.startsWith("#invite=")) return route();
  if (activeWork()) return;
  leaving = true;
  byId("review").hidden = true;
  updateControls();
  reloadWhenIdle();
});

function watchUpdates(registration) {
  let nextWorker;
  byId("reload").addEventListener("click", () => {
    if (activeWork() && !window.confirm("Reload and leave this screen? Unsaved changes will be lost.")) return;
    if (nextWorker) {
      nextWorker.postMessage({ type: "SKIP_WAITING" });
      nextWorker = null;
    } else location.reload();
  });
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
  service.addEventListener?.("message", (event) => {
    const id = event.data?.approve;
    if (busy || activeWork()) {
      byId("push-link").href =
        typeof id === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(id) ? "#approve=" + id : "#pending";
      byId("push-link").hidden = false;
      return;
    }
    location.hash = typeof id === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(id) ? "#approve=" + id : "#pending";
  });
  let controlled = Boolean(service.controller);
  service.addEventListener?.("controllerchange", () => {
    // clients.claim() also fires on the very first install.
    if (controlled) reloadWhenIdle();
    controlled = true;
  });
  service
    .register("/sw.js", { scope: "/" })
    .then(watchUpdates)
    .catch(() => {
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

const supportsAlerts =
  "PushManager" in window &&
  window.Notification &&
  navigator.serviceWorker &&
  (!ios || navigator.standalone || window.matchMedia("(display-mode: standalone)").matches);
let subscription;
let installEvent;
window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  installEvent = event;
  byId("install").hidden = false;
});
byId("install").addEventListener("click", async () => {
  await installEvent.prompt();
  byId("install").hidden = true;
});
navigator.permissions
  ?.query({ name: "notifications" })
  .then((permission) => permission.addEventListener("change", updateControls))
  .catch(() => {});
byId("skip-alerts").addEventListener("click", () => {
  byId("opt-in").hidden = true;
});
byId("enable-alerts").addEventListener("click", () => byId("alert-switch").click());

// The server keeps one device list per approver, so push/subscribe needs a session: callers check signedIn first.
function registerAlerts(sub) {
  return api("push/subscribe", { endpoint: sub.endpoint, keys: sub.toJSON?.().keys });
}

async function restoreAlerts() {
  if (!signedIn || !supportsAlerts || Notification.permission !== "granted") return;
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
  if (!signedIn) {
    announce("Sign in to turn on alerts.", true);
    return;
  }
  if ((await Notification.requestPermission()) !== "granted") {
    announce("Alerts are off. Allow notifications in your browser’s site settings, then try again.", true);
    return;
  }
  const response = await fetch("/api/push/key");
  if (!response.ok) throw Object.assign(new Error(messages.push_unavailable), { code: "push_unavailable" });
  const { publicKey } = await response.json();
  const applicationServerKey = Uint8Array.from(atob(publicKey.replace(/-/g, "+").replace(/_/g, "/")), (c) =>
    c.charCodeAt(0),
  );
  const { pushManager } = await navigator.serviceWorker.ready;
  const sub =
    (await pushManager.getSubscription()) ||
    (await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey }));
  await registerAlerts(sub);
  subscription = sub;
});

function announce(message, error = false) {
  const status = byId(editing ? "sheet-status" : "status");
  if (status.textContent === message) return;
  status.setAttribute("role", error ? "alert" : "status");
  status.textContent = message;
  if (!editing && !document.hidden) status.scrollIntoView?.({ block: "nearest" });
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

const accountHint =
  "The live check was done under a different sign-in. Do the check again with the account signed in here.";

const proposalRoutes = ["proposal", "approval/start", "approval/reject", "approval/finish"];
async function api(endpoint, body, page) {
  if (offline) throw new Error("You’re offline. Reconnect and try again.");
  let response, result;
  try {
    const started = Date.now();
    response = await fetch("/api/" + endpoint, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        "content-type": "application/json",
        ...(keyPathEnabled && !signedIn && byId("access-key").value
          ? { authorization: "Bearer " + byId("access-key").value }
          : {}),
      },
      body: JSON.stringify(body),
    });
    const date = Date.parse(response.headers?.get("Date"));
    if (Number.isFinite(date)) {
      // HTTP dates truncate seconds. Compare the middle of that second with the request midpoint.
      const skew = date + 500 - (started + Date.now()) / 2;
      const correction = Math.abs(skew) > 2000 ? skew : 0;
      if (Math.abs(correction - offset) > 1000) offset = correction;
    }
    if (page) page.more = response.headers?.get("X-Has-More") === "true";
    result = await response.json();
  } catch {
    throw Object.assign(new Error(response ? messages.staging_unavailable : "Check your connection and try again."), {
      code: "network",
    });
  }
  if (!response.ok) {
    // Unknown ids and other approvers' requests share one 404. With a session that means the request is gone;
    // without one (the access key path) only signing in can open it.
    if (response.status === 404 && result.error === "unavailable" && proposalRoutes.includes(endpoint)) {
      result.error = signedIn ? "approval_unavailable" : "sign_in_required";
    }
    if (["approval_unavailable", "presence_expired", "presence_required"].includes(result.error)) proposal = undefined;
    if (["presence_expired", "presence_required"].includes(result.error) && reviewed?.status === "pending") {
      // The server is the authority on the window: a check that ran out between two polls
      // must flip the panel now, not whenever the next poll happens to land.
      reviewed = { ...reviewed, presenceReady: false, presenceExpired: result.error === "presence_expired" };
      updateControls();
    }
    if (result.error === "receipt_refused" || result.error === "receipt_expired") token = undefined;
    if (result.error === "unauthorized") {
      detailId = undefined;
      if (proposalId) announce("Your session ended. Sign in to continue reviewing this request.", true);
      else if (signedIn) announce("Your session ended. Sign in again.", true);
      if (byId("decision").open) byId("decision").close();
      signedIn = false;
      showAccess();
      byId("review").hidden = true;
      reviewed = proposal = token = undefined;
      clearInterval(countdown);
    }
    if (result.error === "sign_in_required") {
      // Keep #approve= so signing in routes straight back to this card.
      showAccess();
      byId("review").hidden = true;
      reviewed = proposal = token = undefined;
      clearInterval(countdown);
    }
    if (result.error === "enroll_passkey_first") {
      rememberCredential(undefined);
      showAccess();
      proposal = token = undefined;
      byId("review").hidden = !(signedIn && reviewed);
    }
    const retry = response.headers?.get("Retry-After");
    const ref = response.headers?.get("cf-ray");
    const message =
      result.error === "presence_required" && result.waitingFor
        ? accountHint
        : response.status === 429 && /^\d+$/.test(retry)
          ? `Too many attempts. Try again in ${retry} seconds.`
          : result.error === "unauthorized" && proposalId
            ? "Your session ended. Sign in to continue reviewing this request."
            : (messages[result.error] ?? messages.staging_unavailable);
    throw Object.assign(new Error(message + (ref && response.status >= 500 ? " Support code " + ref : "")), {
      code: result.error || "service",
    });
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
  needed: "Step 1 of 2: Open PulseGate on your computer and choose Start check. Then return here to approve.",
  expired: "Open PulseGate on your computer and choose Start check again. Then return here to approve.",
  done: "Step 2 of 2: Use your passkey to approve here.",
};

let liveAvailable;
let liveAttempt;
let rawRecordingOnly = false;

function syncLive(state) {
  const option = byId("live-option");
  const eligible = signedIn && (state === "needed" || state === "expired");
  option.hidden = !eligible || !liveAvailable;
  if (!eligible || liveAvailable !== undefined || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") return;
  liveAvailable = false;
  fetch("/api/live/start", { method: "HEAD", cache: "no-store" })
    .then(response => {
      liveAvailable = response.status === 204;
      if (liveAvailable) {
        const option = response.headers.get("X-Clip-Option");
        byId("clip-consent").textContent = response.headers.get("X-Clip-Consent") || "";
        byId("clip-option").hidden = !option;
        byId("clip-label").textContent = option || "";
        syncPresence();
        if (reviewed) byId("consequences").textContent = consequenceText(reviewed);
      }
    })
    .catch(() => { liveAvailable = undefined; });
}

function stopLiveWait(attempt) {
  clearTimeout(attempt.waitTimer);
  attempt.waitTimer = null;
  if (liveAttempt === attempt) byId("live-wait").hidden = true;
}

function stopCapture(attempt) {
  stopLiveWait(attempt);
  attempt.closeGuide?.();
  attempt.closeGuide = null;
  for (const timer of attempt.timers) clearTimeout(timer);
  if (attempt.recorder?.state === "recording") attempt.recorder.stop();
  attempt.frame?.stop();
  attempt.frame = null;
  attempt.framed?.getTracks().forEach(track => track.stop());
  attempt.framed = null;
  attempt.stream?.getTracks().forEach(track => track.stop());
  attempt.stream = null;
  if (liveAttempt === attempt) {
    byId("live-camera").srcObject = null;
    byId("live-frame").hidden = true;
    byId("live-record").hidden = true;
    byId("live-record").onclick = null;
    byId("live-arrow").hidden = true;
    byId("live-hold").hidden = true;
    try { window.speechSynthesis?.cancel(); } catch {}
  }
  if (attempt.audio) void attempt.audio.close();
  attempt.audio = null;
}

function closeLive() {
  if (liveAttempt) {
    liveAttempt.abort.abort();
    stopCapture(liveAttempt);
    liveAttempt = null;
  }
  byId("live-dialog").close();
  (byId("live-option").hidden ? byId("approve") : byId("live-option")).focus();
}

function showLiveConsent() {
  byId("keep-clip").checked = false;
  byId("live-privacy").open = false;
  byId("live-copy").hidden = false;
  byId("live-wait").hidden = true;
  byId("live-frame").hidden = true;
  byId("live-status").textContent = "";
  byId("live-start").hidden = false;
  byId("live-dismiss").textContent = "Not now";
  byId("live-dialog").showModal();
  byId("live-dialog").scrollTop = 0;
  byId("live-heading").focus();
}

function speakLive(text, volume = 1) {
  try {
    if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) return;
    const cue = new window.SpeechSynthesisUtterance(text);
    cue.lang = "en-US";
    cue.rate = 1;
    cue.volume = volume;
    window.speechSynthesis.speak(cue);
  } catch {
    // The arrow and tones work without speech.
  }
}

function frameCamera(video, canvas, showRaw) {
  const { OUT_W, OUT_H, targetCrop, boxCrop, outsideDeadband, stepCrop, drawCrop } = cameraCrop;
  canvas.width = OUT_W;
  canvas.height = OUT_H;
  const ctx = canvas.getContext("2d");
  const videoFrames = typeof video.requestVideoFrameCallback === "function";
  let crop, target, handle, lastFace;
  let held = false, fixedZoom = false, abortRecording;
  let lastFrame = performance.now(), mediaTime = video.currentTime;
  let timer, plain = false, resolveReady, darkSince, sample;
  let nextSample = 0, sum = 0, samples = 0, hasFrame = false;
  function progress() {
    hasFrame = true;
    lastFrame = performance.now();
  }
  function useRaw() {
    plain = true;
    canvas.hidden = true;
    video.className = "plain";
    resolveReady?.();
  }
  function stalledOrDark(force = false) {
    if ((!videoFrames || plain) && video.currentTime > mediaTime) progress();
    mediaTime = video.currentTime;
    const now = performance.now();
    if (now - lastFrame >= 1000) return true;
    if (plain || !crop || !hasFrame) return false;
    if (force || now >= nextSample) {
      let luma;
      try {
        sample ??= lightMeter();
        luma = sample(canvas, 0, 0, OUT_W, OUT_H);
      } catch {
        // An unreadable canvas cannot be checked safely.
        return true;
      }
      if (luma < 8) darkSince ??= now;
      else darkSince = undefined;
      if (abortRecording && now >= nextSample) {
        sum += luma;
        samples++;
      }
      nextSample = now + (abortRecording ? 1000 : 200);
    }
    return darkSince !== undefined && now - darkSince >= 1000;
  }
  // Run independently of the callbacks that may stall on WebKit.
  function check() {
    if (stalledOrDark()) {
      if (abortRecording) return abortRecording();
      if (!plain) {
        useRaw();
        showRaw();
      }
    }
    if (plain || (hasFrame && crop && darkSince === undefined)) resolveReady?.();
    timer = setTimeout(check, 100);
  }
  function nextFrame(now) {
    if (videoFrames) progress();
    draw(now);
    if (hasFrame && !sample && !plain && crop) stalledOrDark();
  }
  function draw(now) {
    const { videoWidth: w, videoHeight: h } = video;
    if (!plain && w && h) {
      if (fixedZoom) {
        // Keep the entire source at 40% of output width, fitting tall tracks too.
        const width = Math.max(w / 0.4, h * OUT_W / OUT_H);
        crop = target = { w: width, x: (w - width) / 2, y: (h - width * OUT_H / OUT_W) / 2 };
      }
      target ??= targetCrop(w, h);
      crop ??= target;
      if (!held && !fixedZoom) {
        if (!abortRecording && lastFace !== undefined && now - lastFace >= 1500) {
          target = targetCrop(w, h);
          lastFace = undefined;
        }
        // Stop even the last few pixels of easing once the recording is stable.
        if (!abortRecording || outsideDeadband(crop, target)) crop = stepCrop(crop, target);
      }
      drawCrop(ctx, video, crop, w, h, "#808080");
    }
    handle = videoFrames ? video.requestVideoFrameCallback(nextFrame) : requestAnimationFrame(nextFrame);
  }
  draw(performance.now());
  check();
  return {
    useRaw,
    ready() {
      if (plain || (!stalledOrDark(true) && hasFrame && crop && darkSince === undefined)) return;
      return new Promise(resolve => { resolveReady = resolve; });
    },
    stalledOrDark,
    meanLuma: () => samples ? Math.round(sum / samples) : undefined,
    defaultZoom() {
      fixedZoom = !plain && (/iPhone|iPad|iPod|Macintosh.*Mobile|Android/i.test(navigator.userAgent)
        || video.videoHeight > video.videoWidth);
      return fixedZoom;
    },
    update(box, now) {
      if (held || fixedZoom || !box) return;
      lastFace = now;
      const next = boxCrop(video.videoWidth, video.videoHeight, box);
      if (!target || outsideDeadband(next, target)) target = next;
    },
    startRecording(abort) {
      clearTimeout(timer);
      abortRecording = abort;
      nextSample = 0;
      if (plain) lastFrame = performance.now();
      check();
    },
    holdCrop(value) {
      held = value;
      // Discard pending motion. Resume only from a fresh, forward-facing box.
      if (held) target = crop;
    },
    stop() {
      clearTimeout(timer);
      resolveReady?.();
      if (videoFrames) video.cancelVideoFrameCallback(handle);
      else cancelAnimationFrame(handle);
      ctx.clearRect(0, 0, OUT_W, OUT_H);
    },
  };
}

function prepareRecorder(attempt, canvas, mimeType) {
  const options = { mimeType, videoBitsPerSecond: 2500000 };
  // Safari can advertise the MIME type but reject a canvas track.
  if (!rawRecordingOnly && typeof canvas?.captureStream === "function") {
    try {
      attempt.framed = canvas.captureStream(30);
      return new MediaRecorder(attempt.framed, options);
    } catch {
      attempt.framed?.getTracks().forEach(track => track.stop());
      attempt.framed = null;
    }
  }
  return new MediaRecorder(attempt.stream, options);
}

function medianFaceSize(sizes) {
  sizes.sort((a, b) => a - b);
  const middle = Math.floor(sizes.length / 2);
  const median = sizes.length % 2 ? sizes[middle] : (sizes[middle - 1] + sizes[middle]) / 2;
  return (Math.round(median * 20) / 20).toFixed(2);
}

function judgeFraming(box, frame, luminance, multiple = false) {
  if (multiple) return "Only one face, please";
  if (!box) return "Look at the camera";
  if (box.width < frame.width * 0.08) return "Move a little closer";
  if (luminance.frame - luminance.face >= 60) return "Turn away from bright light behind you";
  if (luminance.face < 60) return "Find more light";
  return null;
}

function lightMeter() {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 32;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  return (source, x, y, width, height) => {
    ctx.drawImage(source, x, y, width, height, 0, 0, 32, 32);
    const pixels = ctx.getImageData(0, 0, 32, 32).data;
    let sum = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      sum += 299 * pixels[i] + 587 * pixels[i + 1] + 114 * pixels[i + 2];
    }
    return sum / (1024 * 1000);
  };
}

function guideErrorCode(error) {
  switch (error?.name) {
    case "CompileError":
    case "LinkError": return "wasm_compile";
    case "RuntimeError": return "wasm_runtime";
    case "SecurityError":
    case "EvalError": return "csp";
    case "RangeError":
    case "out of memory":
    case "OutOfMemoryError": return "memory";
    case "TimeoutError": return "timeout";
  }
  const message = typeof error === "string" ? error : error?.message;
  if (typeof message === "string") {
    if (/webgl|\bgl context\b/i.test(message)) return "webgl";
    if (/\.tflite|\bmodel\b/i.test(message)) return "model";
  }
  return "other";
}

function importVision() {
  return import("/vision/vision_bundle.mjs");
}

async function loadFaceDetector(attempt) {
  let vision, files;
  let stage = "import";
  try {
    vision = await importVision();
    stage = "fileset";
    files = await vision.FilesetResolver.forVisionTasks("/vision");
  } catch (error) {
    // Both delegates depend on the same import and fileset.
    attempt.guideErr ??= `gpu:${stage},cpu:${stage}`;
    throw error;
  }
  return createFaceDetector(vision.FaceDetector, files, attempt);
}

async function createFaceDetector(FaceDetector, files, attempt) {
  function create(delegate) {
    return FaceDetector.createFromOptions(files, {
      baseOptions: { modelAssetPath: "/vision/blaze_face_short_range.tflite", delegate },
      // Even CPU inference can use WebGL for video input. Avoid Safari's OffscreenCanvas path.
      ...(ios || /Macintosh.*Mobile/i.test(ua) || delegate === "CPU" ? { canvas: document.createElement("canvas") } : {}),
      runningMode: "VIDEO",
    });
  }
  try {
    return await create("GPU");
  } catch (error) {
    attempt.gpuError = guideErrorCode(error);
    try {
      return await create("CPU");
    } catch (cpuError) {
      attempt.guideErr ??= `gpu:${attempt.gpuError},cpu:${guideErrorCode(cpuError)}`;
      throw cpuError;
    }
  }
}

function guidePreview(attempt, video, start) {
  const status = byId("live-status");
  const preview = byId("live-preview");
  const record = byId("live-record");
  const warning = byId("live-warning");
  let detector, animation, timeout, recordingTimer, missing;
  let closed = false, lastTimestamp = -1;
  function detect(now) {
    lastTimestamp = Math.max(lastTimestamp + 1, Math.floor(now));
    return detector.detectForVideo(video, lastTimestamp);
  }
  function close() {
    closed = true;
    clearTimeout(recordingTimer);
    if (timeout !== undefined) clearTimeout(timeout);
    if (animation !== undefined) cancelAnimationFrame(animation);
    try { detector?.close(); } catch {}
    detector = null;
  }
  attempt.closeGuide = close;
  // Keep recording independent of preview animation and allow a slow guide to join late.
  function checkRecording() {
    if (closed) return;
    recordingTimer = setTimeout(checkRecording, 250);
    showRecordingTime(attempt.recording);
    if (!detector || video.readyState < 2 || video.paused) return;
    const now = performance.now();
    try {
      const { detections } = detect(now);
      attempt.checks++;
      if (detections.length) attempt.found++;
      const box = detections.length === 1 && detections[0].boundingBox;
      if (!attempt.defaultZoom && box && video.videoWidth && box.width > 0 && box.width <= video.videoWidth) {
        attempt.faceSizes.push(box.width / video.videoWidth);
      }
      attempt.frame.update(box, now);
      const { first, end } = attempt.recording.cue;
      const ms = now - attempt.recording.start;
      if (detections.length || (ms >= first && ms < end)) missing = undefined;
      else missing ??= now;
      warning.hidden = missing === undefined || now - missing <= 1000;
    } catch {
      // A transient read failure must not disable the remaining checks.
      if (!attempt.checks && attempt.guide === "ok") attempt.recordingReadFailed = true;
      warning.hidden = true;
    }
  }
  attempt.beginChecks = () => {
    attempt.checks = attempt.found = 0;
    attempt.faceSizes = [];
    if (animation !== undefined) cancelAnimationFrame(animation);
    recordingTimer = setTimeout(checkRecording, 250);
  };
  let manual = false;
  function fallback(reason) {
    if (closed || attempt.started || manual) return;
    attempt.guide = reason;
    if (reason === "timeout") attempt.guideErr ??= `gpu:${attempt.gpuError ?? "timeout"},cpu:timeout`;
    attempt.defaultZoom = attempt.frame.defaultZoom();
    manual = true;
    status.textContent = "Look at the camera";
    preview.className = "";
    record.disabled = false;
    record.focus();
  }
  preview.className = "";
  warning.hidden = true;
  record.disabled = true;
  status.textContent = "Loading face guide…";
  if (!window.WebAssembly) return fallback("no_wasm");
  timeout = setTimeout(() => fallback("timeout"), 12000);
  loadFaceDetector(attempt).then(loaded => {
    if (closed) return loaded.close();
    detector = loaded;
    if (manual || attempt.started) return;
    const mean = lightMeter();
    let last = -Infinity, previous, since, spoken;
    function check(now) {
      if (closed || attempt.started || manual) return;
      animation = requestAnimationFrame(check);
      if (now - last < 80 || video.readyState < 2 || video.paused) return;
      try {
        const { detections } = detect(now);
        if (attempt.guide !== "ok") {
          clearTimeout(timeout);
          attempt.guide = "ok";
        }
        const box = detections.length === 1 && detections[0].boundingBox;
        attempt.frame.update(box, now);
        const frame = { width: video.videoWidth, height: video.videoHeight };
        const hint = judgeFraming(box, frame, box && {
          frame: mean(video, 0, 0, frame.width, frame.height),
          face: mean(video, box.originX, box.originY, box.width, box.height),
        }, detections.length > 1);
        if (hint !== previous || now - last > 500) {
          previous = hint;
          since = now;
          spoken = false;
          status.textContent = hint ?? "Hold still";
          preview.className = hint ? "" : "ready";
        }
        const elapsed = now - since;
        record.disabled = !!hint || elapsed < 1000;
        if (hint && !spoken && elapsed >= 2000) {
          speakLive(hint);
          spoken = true;
        }
        if (!hint && elapsed >= 1500) start();
      } catch {
        warning.hidden = true;
        fallback("detect_error");
      } finally {
        last = now;
      }
    }
    animation = requestAnimationFrame(check);
  }).catch(() => {
    fallback(detector ? "detect_error" : "load_failed");
  });
}

function showRecordingTime({ start, duration }) {
  const left = Math.ceil((duration - (performance.now() - start)) / 1000);
  const display = Math.max(1, left) + "s";
  const remaining = byId("live-remaining");
  if (remaining.textContent !== display) remaining.textContent = display;
}

// Fetch exposes no boundary between upload and processing. Count up through
// both, including a retry, and never imply a verdict from the time elapsed.
function showLiveWait(attempt) {
  const start = performance.now();
  const estimate = byId("live-estimate");
  estimate.textContent = byId("live-budget").textContent;
  byId("live-wait").hidden = false;
  let longWait = false;
  byId("live-elapsed").textContent = "0s";
  function update() {
    if (liveAttempt !== attempt || attempt.waitTimer === null || attempt.abort.signal.aborted) return;
    const elapsed = Math.floor((performance.now() - start) / 1000);
    byId("live-elapsed").textContent = elapsed + "s";
    if (elapsed >= 75 && !longWait) {
      longWait = true;
      estimate.textContent = "Still waiting for the result. Keep this screen open.";
    }
    attempt.waitTimer = setTimeout(update, 1000);
  }
  attempt.waitTimer = setTimeout(update, 1000);
}

function recordLive(attempt, schedule, mimeType) {
  const { plan, cues, duration } = schedule;
  const status = byId("live-status");
  const chunks = [];
  return new Promise((resolve, reject) => {
    function begin(recorder) {
      recorder.ondataavailable = event => chunks.push(event.data);
      recorder.onerror = error => {
        rawRecordingOnly = true;
        reject(error);
      };
      recorder.onstop = () => {
        const type = (chunks[0]?.type || recorder.mimeType || mimeType).split(";")[0].toLowerCase();
        attempt.recMime = type === "video/mp4" ? "mp4" : type === "video/webm" ? "webm" : "other";
        resolve(new Blob(chunks, { type: mimeType.split(";")[0] }));
      };
      recorder.start();
    }
    function cameraStopped() {
      attempt.frozen = true;
      reject(new Error("camera stopped"));
    }

    attempt.recorder ??= prepareRecorder(attempt, null, mimeType);
    try {
      begin(attempt.recorder);
    } catch (error) {
      // Some implementations defer track validation until start().
      if (!attempt.framed || attempt.recorder.state !== "inactive") throw error;
      attempt.framed.getTracks().forEach(track => track.stop());
      attempt.framed = null;
      attempt.recorder = prepareRecorder(attempt, null, mimeType);
      begin(attempt.recorder);
    }
    attempt.usedFraming = !!attempt.framed;
    if (!attempt.framed) attempt.frame.useRaw();
    attempt.frame.startRecording(cameraStopped);
    attempt.recording = { start: performance.now(), duration, cue: cues[0] };
    byId("live-phase-name").textContent = "Recording";
    showRecordingTime(attempt.recording);
    attempt.beginChecks();
    const clock = attempt.audio.currentTime;
    const at = (ms, fn) => attempt.timers.push(setTimeout(fn, ms));
    const arrow = byId("live-arrow");
    const hold = byId("live-hold");
    const { start, prepare, first, second, end } = cues[0];
    const left = plan[0] === "turn-left";
    const announce = text => {
      status.textContent = text;
      speakLive(text);
    };
    for (let ms = 0; ms < start; ms += 1000) {
      at(ms, () => { status.textContent = "Face the camera. Starting in " + Math.ceil((start - ms) / 1000); });
    }
    at(start, () => announce("Look at the camera"));
    at(prepare, () => {
      // Only the preview is mirrored. Screen left is the viewer's own left.
      arrow.className = left ? "" : "right";
      arrow.hidden = false;
      announce(left ? "Get ready to turn left" : "Get ready to turn right");
    });
    at(first, () => {
      attempt.frame.holdCrop(true);
      byId("live-warning").hidden = true;
      arrow.className = left ? "active" : "right active";
      hold.style.animationDuration = (second - first) + "ms";
      hold.hidden = false;
      announce("Turn now and hold");
    });
    at(second, () => {
      arrow.hidden = true;
      hold.hidden = true;
      announce("Look back at the camera");
    });
    at(end, () => {
      attempt.frame.holdCrop(false);
      announce("Hold still");
    });
    for (const ms of [first, second]) {
      const tone = attempt.audio.createOscillator();
      const volume = attempt.audio.createGain();
      volume.gain.value = 0.15;
      tone.connect(volume);
      volume.connect(attempt.audio.destination);
      tone.start(clock + ms / 1000);
      tone.stop(clock + ms / 1000 + 0.14);
    }
    at(duration, () => {
      if (attempt.frame.stalledOrDark(true)) cameraStopped();
      attempt.canvasLuma = attempt.frame.meanLuma();
      stopCapture(attempt);
    });
  });
}

async function startLive() {
  if (liveAttempt) return;
  const keepClip = !byId("clip-option").hidden && byId("keep-clip").checked;
  byId("keep-clip").checked = false;
  speakLive("Ready", 0);
  const attempt = { timers: [], abort: new AbortController() };
  liveAttempt = attempt;
  const { signal } = attempt.abort;
  const id = proposalId;
  const status = byId("live-status");
  const video = byId("live-camera");
  const preview = byId("live-preview");
  byId("live-copy").hidden = true;
  byId("live-start").hidden = true;
  byId("live-dismiss").textContent = "Cancel";
  status.textContent = "Starting the camera…";
  status.focus();
  let passed = false;
  let message = "Camera unavailable. Check your permissions and try again.";
  try {
    const mime = ["video/webm;codecs=vp8", "video/webm", "video/mp4"].find(type => MediaRecorder.isTypeSupported(type));
    if (!mime) throw new Error();
    attempt.audio = new AudioContext();
    await attempt.audio.resume();
    signal.throwIfAborted();
    try {
      attempt.stream = await navigator.mediaDevices.getUserMedia({
        audio: false, video: { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 960 }, frameRate: { ideal: 30 } },
      });
    } catch (error) {
      if (error.name !== "OverconstrainedError" || signal.aborted) throw error;
      attempt.stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: "user" } });
    }
    signal.throwIfAborted();
    byId("live-phase-name").textContent = "Preview";
    byId("live-remaining").textContent = "";
    byId("live-frame").hidden = false;
    byId("live-fit").setAttribute("aria-pressed", "false");
    byId("live-dialog").scrollTop = 0;
    video.className = "";
    preview.hidden = false;
    video.srcObject = attempt.stream;
    await video.play();
    signal.throwIfAborted();
    attempt.frame = frameCamera(video, preview, () => {
      attempt.framed?.getTracks().forEach(track => track.stop());
      attempt.framed = null;
      attempt.recorder = null;
    });
    attempt.recorder = prepareRecorder(attempt, preview, mime);
    if (!attempt.framed) attempt.frame.useRaw();
    const record = byId("live-record");
    record.hidden = false;
    await new Promise(resolve => {
      record.onclick = () => {
        if (record.disabled || attempt.started) return;
        attempt.started = true;
        try { window.speechSynthesis?.cancel(); } catch {}
        resolve();
      };
      guidePreview(attempt, video, record.onclick);
      signal.addEventListener("abort", resolve, { once: true });
    });
    signal.throwIfAborted();
    record.hidden = true;
    preview.className = "";
    status.textContent = "Getting ready…";
    status.focus();
    await attempt.audio.resume();
    signal.throwIfAborted();
    await attempt.frame.ready();
    signal.throwIfAborted();
    message = "Could not start the check. Try again in two minutes.";
    const start = await fetch("/api/live/start", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id }), signal,
    });
    if (!start.ok) throw new Error();
    const schedule = await start.json();
    signal.throwIfAborted();
    await attempt.frame.ready();
    signal.throwIfAborted();
    message = "The recording failed. Try again.";
    const clip = await recordLive(attempt, schedule, mime);
    stopCapture(attempt);
    signal.throwIfAborted();
    status.textContent = "Sending and checking video…";
    showLiveWait(attempt);
    message = "The check could not finish. Try again.";
    const upload = () => fetch("/api/live/submit?nonce=" + encodeURIComponent(schedule.nonce), {
      method: "POST", body: clip, signal,
      headers: {
        ...(keepClip ? { "X-Keep-Clip": "1" } : {}),
        "X-Rec-Mime": attempt.recMime,
        ...(attempt.canvasLuma !== undefined ? { "X-Canvas-Luma": String(attempt.canvasLuma) } : {}),
        ...(attempt.guideErr ? { "X-Guide-Error": attempt.guideErr } : {}),
        "X-Guide": attempt.recordingReadFailed && !attempt.checks ? "detect_error" : attempt.guide,
        ...(attempt.usedFraming && attempt.defaultZoom ? { "X-Default-Zoom": "1", "X-Face-Size": "na" } : {}),
        "X-Framed": attempt.usedFraming ? "1" : "0",
        ...(attempt.faceSizes?.length ? { "X-Face-Size": medianFaceSize(attempt.faceSizes) } : {}),
        ...(attempt.checks ? { "X-Client-Face": (attempt.found / attempt.checks).toFixed(1) } : {}),
      },
    });
    let response = await upload();
    if (response.status === 503 && response.headers.get("Retry-After") === "1") {
      status.textContent = "Retrying the upload…";
      await new Promise(resolve => setTimeout(resolve, 1000));
      signal.throwIfAborted();
      status.textContent = "Sending and checking video…";
      response = await upload();
    }
    const result = await response.json();
    passed = response.ok && result.pass === true;
    if (passed) {
      signal.throwIfAborted();
      message = "Live check passed. Use your passkey to approve.";
      stopLiveWait(attempt);
      status.textContent = "Live check passed. Updating the request…";
      await pollReview();
    } else if (response.status === 429) message = "Too many checks. Wait two minutes before trying again.";
    else if (result.reason === "no_face") message = "We lost your face. Keep your face in view and hold the phone steady in even light.";
    else if (result.reason === "no_live_signal") message = "We couldn't read a live signal. Face a window or a lamp and hold still before and after the turn.";
    else if (result.reason?.startsWith("step_missed:")) message = "We didn't see the whole turn. Turn when you hear 'turn now', hold until 'look back', then face the camera.";
    else if (result.reason === "too_short") message = "The video was too short. Keep this page open during the check.";
  } catch {
    if (attempt.frozen) message = "The camera stopped. Try again.";
  } finally {
    stopCapture(attempt);
    if (liveAttempt === attempt) {
      liveAttempt = null;
      status.textContent = message;
      byId("live-copy").hidden = passed;
      byId("live-start").hidden = passed;
      byId("live-dismiss").textContent = passed ? "Continue" : "Not now";
      status.focus();
    }
  }
}

byId("live-option").onclick = showLiveConsent;
byId("live-fit").onclick = () => {
  const control = byId("live-fit");
  control.setAttribute("aria-pressed", String(control.getAttribute("aria-pressed") !== "true"));
};
byId("live-start").onclick = startLive;
byId("live-dismiss").onclick = closeLive;
byId("live-dialog").oncancel = closeLive;
window.addEventListener("pagehide", () => { if (liveAttempt) closeLive(); });
document.addEventListener("visibilitychange", () => {
  if (document.hidden && liveAttempt?.audio) closeLive();
});

function syncPresence() {
  const state = proposalId ? presenceState(reviewed) : undefined;
  const panel = byId("presence-panel");
  syncLive(state);
  panel.hidden = !state;
  if (!state) {
    byId("presence-steps").textContent = "";
    return;
  }
  const word = { needed: "Waiting for live check", done: "Live check complete", expired: "Live check expired" }[state];
  if (byId("presence-state").textContent !== word) byId("presence-state").textContent = word;
  panel.className = state;
  byId("send-link").hidden = state === "done";
  byId("send-link").href =
    "mailto:?subject=PulseGate&body=" +
    encodeURIComponent(
      "Open PulseGate on your computer and select Start check. Review the request at " +
        location.origin +
        "/#approve=" +
        proposalId,
    );
  const text = liveAvailable && state !== "done"
    ? "Use your camera or choose Start check on your computer."
    : presenceText[state];
  if (byId("presence-steps").textContent !== text) byId("presence-steps").textContent = text;
}

function updateControls() {
  const denied = supportsAlerts && Notification.permission === "denied";
  byId("alerts").hidden = !signedIn && (!credentialId || !byId("account").hidden || !byId("access").hidden);
  byId("alert-switch").setAttribute("aria-checked", String(Boolean(subscription)));
  byId("alert-info").textContent = !supportsAlerts
    ? "Use a browser that supports alerts."
    : denied
      ? ios
        ? "Allow alerts in Settings, then Notifications, then PulseGate."
        : "Alerts are blocked. Open site settings and allow notifications."
      : subscription
        ? "On · Notify me about new requests"
        : "Off · Turn on alerts";
  if (subscription) byId("opt-in").hidden = true;
  byId("reauth").hidden = !(signedIn && proposalId && !credentialId);
  byId("reauthenticate").disabled = busy || offline;
  byId("reload").disabled = busy;
  byId("cancel-invite").disabled = busy;
  byId("empty-help").textContent = subscription
    ? "New requests will appear here. We’ll send an alert to this device."
    : "New requests from your agents will appear here. Turn on alerts to get a notification on your phone.";
  const pending = proposalId ? reviewed?.status === "pending" : Boolean(proposal);
  validateRule();
  buttons.forEach((button) => {
    button.disabled = busy || offline || leaving;
  });
  if (!supportsAlerts || denied) byId("alert-switch").disabled = true;
  for (const id of ["approve", "reject"]) {
    byId(id).hidden = !pending || leaving || (signedIn && !credentialId);
    byId(id).disabled = busy || offline || leaving || !credentialId || !pending;
  }
  if (rejectSheet.open && (byId("reject").hidden || byId("reject").disabled)) {
    closeReject();
    if (busy && !offline) announce("Rejection closed because another action started.");
  }
  if (proposalId && presenceState(reviewed) && presenceState(reviewed) !== "done") {
    byId("approve").disabled = true;
    byId("typed-approve").disabled = true;
  }
  syncPresence();
  byId("wrong-recipient").disabled = byId("reject").hidden || byId("reject").disabled;
  if (
    proposalId &&
    reviewed?.tool === "data.delete" &&
    (!reviewed.args?.resource || byId("delete-target").value.trim() !== reviewed.args.resource)
  ) {
    byId("approve").disabled = true;
  }
  approval.syncControls(byId("approve").disabled, byId("presence-panel").hidden ? undefined : "presence-steps");
  byId("redeem").hidden = Boolean(proposalId) || !token;
  byId("again").hidden = Boolean(proposalId) || byId("review").hidden || pending || Boolean(token);
}

class PasskeyUnavailable extends Error {}

function requirePasskey(method) {
  const credential = globalThis.PublicKeyCredential;
  if (
    typeof navigator.credentials?.[method] !== "function" ||
    typeof credential?.parseRequestOptionsFromJSON !== "function" ||
    (method === "create" && typeof credential.parseCreationOptionsFromJSON !== "function")
  ) {
    throw new PasskeyUnavailable("Open this page in a current browser with passkey support.");
  }
}

function hideBrowserRecovery() {
  const recovery = byId("passkey-recovery");
  if (recovery) recovery.hidden = true;
}

let retryControl;
byId("retry-action").addEventListener("click", () => {
  if (busy || !retryControl) return;
  byId("retry-action").hidden = true;
  const control = byId(retryControl);
  if (retryControl === "approve" && (!proposalId || needsHold(reviewed))) {
    byId(byId("typed-confirm").hidden ? "approve" : "typed-approve").focus();
  } else control.click();
});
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
      (linkedChallengePending
        ? " If the first prompt is still active, wait for it to expire. If the approval expires first, ask the agent for a new request."
        : "");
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

function handle(id, callback, eventName = "click", target = id) {
  const run = async (event, typed) => {
    event.preventDefault();
    if (id === "reject" && rejectSheet.open) closeReject();
    if ((id === "approve" || id === "reject") && (byId(id).hidden || byId(id).disabled)) return;
    if (busy || offline || leaving) return;
    const passkeyControl = [
      "signin",
      "remembered",
      "enrollment",
      "approve",
      "reauthenticate",
      "rule-form",
      "undo",
    ].includes(id);
    if (passkeyControl) hideBrowserRecovery();
    byId("retry-action").hidden = true;
    busy = true;
    if (id === "approve") byId(id).setAttribute("data-verifying", "true");
    updateControls();
    try {
      await callback(typed);
    } catch (error) {
      if (error.name === "NotAllowedError" && id === "approve" && proposalId && !signedIn && !reviewed) return;
      if (passkeyControl && error.name === "NotAllowedError") {
        if (!editing) {
          retryControl = id === "enrollment" ? "enroll" : id;
          byId("retry-action").hidden = false;
        }
        announce(
          id === "approve"
            ? "Cancelled. Nothing was approved. Try again when ready."
            : "Cancelled. Try again when ready.",
          true,
        );
      } else if (
        passkeyControl &&
        (error instanceof PasskeyUnavailable || ["InvalidStateError", "SecurityError"].includes(error.name))
      ) {
        showBrowserRecovery(id === "enrollment" ? "enroll" : id === "rule-form" ? "save-rule" : id);
        announce("Passkeys are unavailable here. Open this link in your browser.", true);
      } else if (
        proposalId &&
        reviewed &&
        ["approve", "reject"].includes(id) &&
        ["network", "approval_unavailable", "staging_unavailable"].includes(error.code)
      ) {
        await reconcile(error);
      } else announce(typeof error.code === "string" ? error.message : "We couldn’t finish. Try again.", true);
    } finally {
      if (id === "approve") byId(id).removeAttribute("data-verifying");
      busy = false;
      updateControls();
    }
  };
  if (id === "approve") return window.approvalGesture(byId(id), run, prepareApproval, holdAgain);
  (typeof target === "string" ? byId(target) : target).addEventListener(eventName, run);
}

byId("visibility").addEventListener("click", () => {
  const key = byId("access-key");
  key.type = key.type === "password" ? "text" : "password";
  const label = key.type === "password" ? "Show" : "Hide";
  byId("visibility").textContent = label;
  byId("visibility").setAttribute("aria-label", label + " access key");
});

function showAccess() {
  byId("boot").hidden = true;
  byId("tabs").hidden = byId("inbox").hidden = !signedIn || Boolean(invite);
  byId("welcome").hidden = signedIn && !invite;
  byId("result").hidden = true;
  byId("opt-in").hidden = true;
  byId("passkey-info").textContent = credentialId
    ? "Signed in with a passkey on this device."
    : "Sign in with your passkey to approve on this device.";
  if (!signedIn) {
    navigation++;
    if (!byId("snack").hidden) dismissSnack();
    byId("device-list").replaceChildren?.();
    if (deviceSheet.open) closeDeviceSheet();
    byId("rules").replaceChildren();
    byId("rule-empty").hidden = true;
    byId("rule-count").textContent = "";
    byId("live-examples").replaceChildren();
    byId("always-list").replaceChildren();
    byId("guide-consent").textContent = "";
    byId("retry-action").hidden = true;
    byId("new-requests").hidden = true;
    byId("decisions").replaceChildren();
    byId("requests").replaceChildren();
    byId("decision-body").replaceChildren?.();
    byId("result-info").textContent = "";
    byId("identity").textContent = "";
    resultId = undefined;
    byId("badge").hidden = true;
    byId("empty").hidden = true;
    byId("skeleton").hidden = false;
    for (const panel of Object.values(panels)) byId(panel).hidden = true;
    if (editing) closeEditor();
    subscription = undefined;
    waiting = [];
    queued = [];
    pendingLoaded = false;
    decisions = [];
  }
  byId("practice").hidden = true;
  byId("auth").hidden = signedIn && !invite;
  byId("account").hidden = signedIn;
  byId("signin").className = invite ? "quiet" : "approve";
  byId("remembered").hidden = !credentialId;
  byId("enrollment").hidden = !invite;
  byId("invite").value = invite || "";
  byId("show-invite").hidden = Boolean(invite);
  byId("settings").hidden = byId("access").hidden = signedIn || !keyPathEnabled;
  byId("signout").hidden = !signedIn;
}

function minutesLeft(expiresAt) {
  return Math.max(0, Math.ceil((expiresAt - now()) / 60000));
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

// Pending and history summaries have a catalog title but may omit the tool.
// A real command's folder can literally end in " (test only)".
function isSimulated({ summary, title, tool }) {
  return (
    tool !== "shell.command" &&
    title !== "Run a shell command" &&
    !summary?.startsWith('Run "') &&
    Boolean(summary?.endsWith(" (test only)"))
  );
}

function actionTitle(row) {
  return row.title + (isSimulated(row) ? " (test only)" : "");
}
function actionSummary(row) {
  return isSimulated(row) ? row.summary.replace(/ \(test only\)$/, "") : row.summary;
}

function keyFact(row) {
  const text = actionSummary(row);
  for (const pattern of [
    /^(?:Send|Refund) (€[\d,.]+) /,
    /^Delete (.+) in \S+$/,
    /^Deploy (.+) to production$/,
    /^Email .+ to ([\d,]+ recipients?)$/,
    /^Grant (.+)$/,
    /^Run "(.+)" in .+$/,
  ]) {
    const match = text.match(pattern);
    if (match) return localMoney(match[1]);
  }
  return text;
}

function shortAgentId(id) {
  return id.length <= 12 ? id : id.slice(-6);
}
function agentLabel(row) {
  const name = row.agentName || "Unknown agent";
  return row.agentId ? `${name} · ${shortAgentId(row.agentId)}` : name;
}
// Keep the original label and identifier in request details and decision history.
function agentName(row) {
  return row.agentName === "executor" ? "AI agent" : row.agentName || "Unknown agent";
}
function tickCard(row, button, bar, time) {
  bar.value = Math.max(0, row.expiresAt - now());
  const seconds = Math.ceil(bar.value / 1000);
  button.setAttribute("aria-disabled", String(!seconds));
  time.textContent = !seconds
    ? "Expired"
    : seconds < 60
      ? seconds + " s left"
      : minutesLeft(row.expiresAt) + " min left";
}
function renderInbox() {
  const count = waiting.length;
  byId("badge").textContent = String(count);
  byId("badge").hidden = !count;
  byId("waiting").textContent = count ? count + (count === 1 ? " request waiting" : " requests waiting") : "";
  byId("empty").hidden = Boolean(count);

  byId("practice").hidden = Boolean(count || !credentialId || !byId("review").hidden);
  const focused = document.activeElement;
  let restore;
  byId("requests").replaceChildren(
    ...waiting.map((row) => {
      const button = document.createElement("button");
      button.id = "card-" + row.id;
      if (focused?.id === button.id) restore = button;
      if (row.id === proposalId) button.setAttribute("aria-current", "true");
      const risk = element("span", riskLabel(row.risk));
      risk.className = "risk " + row.risk;
      const ambiguous = waiting.some(other => other.agentId !== row.agentId && agentName(other) === agentName(row));
      const agent = element("span", ambiguous ? agentLabel(row) : agentName(row));
      agent.className = "agent";
      const bar = document.createElement("progress");
      bar.max = 300000;
      bar.value = Math.max(0, row.expiresAt - now());
      bar.setAttribute("aria-hidden", "true");
      button.append(
        agent,
        risk,
        element("span", actionTitle(row)),
        element("strong", keyFact(row)),
        bar,
        element("small", ""),
      );
      tickCard(row, button, bar, button.children[5]);
      const target = row.summary.match(/^(?:Send|Refund) €[\d,.]+ (?:to|on) ([^ ]+)/)?.[1];
      if (target) button.append(readable(element("small", ""), target));
      button.addEventListener("pointerdown", () => {
        pressedId = row.id;
      });

      button.addEventListener("click", (event) => {
        if (
          busy ||
          offline ||
          leaving ||
          (event?.detail && pressedId && pressedId !== row.id) ||
          row.expiresAt <= now()
        )
          return;
        if (dirtyReview() && !confirmDiscard()) return;
        const hash = "#approve=" + row.id;
        if (proposalId) history.replaceState(history.state, "", hash);
        else history.pushState({ fromFeed: true }, "", hash);
        void route();
      });
      return button;
    }),
  );
  restore?.focus({ preventScroll: true });
}

function removeReviewed() {
  if (!signedIn) return;
  pendingVersion++;
  byId("skeleton").hidden = true;
  waiting = waiting.filter((row) => row.id !== proposalId && row.expiresAt > now());
  updateBadge(waiting.length);
  renderInbox();
}

function dirtyReview() {
  return proposalId && !byId("review").hidden && (byId("delete-target").value || byId("approval-value").value);
}
function confirmDiscard() {
  return !window.confirm || window.confirm("Discard what you typed?");
}
function backToFeed() {
  if (busy) return;
  if (!signedIn && dirtyReview() && !confirmDiscard()) return;
  if (signedIn) history.back();
  else location.hash = "#requests";
}

byId("back").addEventListener("click", backToFeed);
window.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || byId("reject-sheet").open || byId("review").hidden) return;
  for (const id of ["arguments", "camera-details"])
    if (byId(id).open) {
      byId(id).open = false;
      return;
    }
  if (!byId("typed-confirm").hidden) {
    approval.collapse();
    return;
  }
  backToFeed();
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
  dismissTimer = window.setTimeout(dismissSnack, rule ? 10000 : 4000);
}

for (const event of ["mouseenter", "focusin", "mouseleave", "focusout"]) {
  byId("snack").addEventListener(event, () => {
    window.clearTimeout(dismissTimer);
    if (event === "mouseleave" || event === "focusout") dismissTimer = window.setTimeout(dismissSnack, 10000);
  });
}

function vibrate() {
  try {
    navigator.vibrate?.(10);
  } catch {
    // Haptics are optional.
  }
}

function finishDecision(approved, reason) {
  if (leaving) return;
  clearInterval(countdown);
  reviewed.status = approved ? "approved" : "rejected";
  if (!approved) reviewed.rejectReason = reason;
  updateControls();
  if (!signedIn) return review();
  const item = reviewed,
    id = proposalId;
  removeReviewed();
  history.replaceState(null, "", "#requests");
  void route();
  showResult(item, id, approved ? "Approved" : "Rejected");
  if (approved) void enrichResult(id);
}

const currencyFormat = new Intl.NumberFormat(undefined, { style: "currency", currency: "EUR" });
const euros = (minor) => currencyFormat.format(minor / 100);
// Catalog summaries use en-US currency. Only reformat the payment prefix.
function localMoney(text) {
  return text.replace(
    /^(Send |Refund )?€([\d,]+\.\d{2})(?= |$)/,
    (_, verb, digits) => (verb || "") + currencyFormat.format(Number(digits.replaceAll(",", ""))),
  );
}
function readable(node, text) {
  if (!document.createTextNode || !text.includes("@")) {
    node.textContent = text;
    return node;
  }
  node.replaceChildren();
  const addressStart = text.lastIndexOf(" ", text.indexOf("@")) + 1;
  node.append(document.createTextNode(text.slice(0, addressStart)));
  const parts = text.slice(addressStart).split(/(?<=[@.])/);
  for (const [i, part] of parts.entries()) {
    if (i) node.append(document.createElement("wbr"));
    node.append(document.createTextNode(part));
  }
  return node;
}

const kinds = new Map([
  ["payments.send", "Payments"],
  ["payments.refund", "Refunds"],
  ["email.send", "Single-recipient emails"],
]);
const editor = byId("rule-form");
// The site build supplies consentText from shared/consent.cjs.
let paymentCeiling;

let dailyCeiling, emailCeiling;
function icon(kind) {
  const paths = {
    delete: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5m4-5v5",
    deploy: "M4 15v5h16v-5M12 16V3m-5 5 5-5 5 5",
    access: "M3 20v-2a6 6 0 0112 0v2M5 7a4 4 0 108 0 4 4 0 10-8 0M16 11h6m-3-3v6",
    email: "M3 5h18v14H3zM3 6l9 7 9-7",
    payment: "M3 5h18v14H3zM3 10h18M6 15h4",
    other: "M4 5h16v14H4zM8 9l3 3-3 3m5 0h3",
    camera: "M3 6h5l2-3h4l2 3h5v14H3zM8 13a4 4 0 108 0 4 4 0 10-8 0",
  };
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const path = document.createElementNS(svg.namespaceURI, "path");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  path.setAttribute("d", paths[kind]);
  svg.append(path);
  return svg;
}
function sectionMessage(text, error = false) {
  const item = element("li", text);
  item.className = error ? "rule-warning" : "section-info";
  return item;
}
function renderGuide({ maxPayment, paymentLabels, rows, requested, maxDaily, maxEmails }) {
  paymentCeiling = maxPayment / 100;
  dailyCeiling = (maxDaily ?? ruleLimits.daily) / 100;
  emailCeiling = maxEmails ?? ruleLimits.emails;
  byId("maximum").max = String(paymentCeiling);
  const payments = paymentLabels.map((label, index) => (index ? label.toLowerCase() : label)).join(" and ");
  const examples = [payments + " of €" + paymentCeiling + " or more"];
  const list = byId("always-list");
  list.replaceChildren();
  const reasons = [
    [/delet/i, "delete", "Can’t be undone"],
    [/deploy/i, "deploy", "Affects everyone using the service"],
    [/access/i, "access", "Changes who can manage your account"],
    [/email/i, "email", "Reaches more than one person"],
    [/payment|refund/i, "payment", "Moves money above your limit"],
  ];
  // The guide lists example requests. Multi-recipient mail is never eligible
  // for the single-recipient rule.
  const examplesByKind = rows.slice();
  if (rows.length && !rows.some((row) => /email/i.test(row.label)))
    examplesByKind.push({ label: "Email to many people", live: false });
  for (const { label, live } of examplesByKind) {
    if (live) examples.push(label);
    const [, kind, why] = reasons.find(([pattern]) => pattern.test(label)) ?? [
      null,
      "other",
      "Runs a command on your computer",
    ];
    const row = element("li", "");
    const copy = element("div", "");
    copy.append(element("strong", label), element("small", why));
    const badge = element("span", live ? "Passkey + live check" : "Passkey");
    badge.className = "chip" + (live ? " high" : "");
    if (live) badge.append(icon("camera"));
    row.append(icon(kind), copy, badge);
    list.append(row);
  }
  if (!rows.length) list.append(sectionMessage("No requests always need approval."));
  if (requested.live) examples.push(requested.label);
  byId("live-examples").replaceChildren(...examples.map((text) => element("li", text)));
  const live = rows.filter((row) => row.live).length;
  for (const [id, n] of [
    ["pass-count", examplesByKind.length - live],
    ["live-count", live],
  ])
    byId(id).textContent = n + (n === 1 ? " rule" : " rules");
}

function ruleState(rule) {
  if (!rule) return "Off: asks you every time";
  if (!rule.valid) {
    const problem = rule.problem || "Check the limits";
    return "Needs fixing: " + problem[0].toLowerCase() + problem.slice(1);
  }
  if (rule.action === "email.send") {
    return `Up to ${rule.dailyLimitMinor} ${rule.dailyLimitMinor === 1 ? "email" : "emails"} a day`;
  }
  return `Up to ${euros(rule.maxAmountMinor)} per request, ${euros(rule.dailyLimitMinor)} per day`;
}

function ruleButton(text, callback) {
  const button = element("button", text);
  button.type = "button";
  button.addEventListener("click", () => {
    if (!busy && !leaving) return callback();
  });
  return button;
}

function ruleRow(action, rule) {
  const label = rule?.label ?? kinds.get(action) ?? "Unsupported rule";
  const item = element("li", "");
  const state = element("div", ruleState(rule));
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
    const format = action === "email.send" ? String : euros;
    const usage =
      format(used) +
      " of " +
      format(limit) +
      " today" +
      (used >= limit ? " · Limit reached" : used > limit * 0.8 ? " · Near limit" : "");
    meter.setAttribute("aria-valuetext", usage);
    const bar = element("div", "");
    bar.className = used > limit * 0.8 ? "usage amber" : "usage";
    bar.style.width = Math.min(100, (used / limit) * 100) + "%";
    meter.append(bar);
    state.append(meter, element("small", usage));
  }
  item.append(element("strong", label), state);
  const agent = rule?.agentId ? shortAgentId(rule.agentId) : "";
  const scope = agent ? ` for ${agent}` : "";
  if (agent) item.append(element("small", `Only for agent ${agent}`));
  const actions = element("div", "");
  actions.className = "rule-actions";
  if (kinds.has(action)) {
    const edit = ruleButton(rule ? "Edit" : "Turn on", () => openEditor(action, rule));
    edit.id = editKey(action, rule);
    edit.setAttribute("aria-label", `${edit.textContent} ${label}${scope}`);
    actions.append(edit);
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
    off.setAttribute("aria-label", `Turn off ${label}${scope}`);
    actions.append(off);
  }
  item.append(actions);
  return item;
}

async function loadRules() {
  const list = byId("rules");
  const version = navigation;
  if (offline && list.children.length) return;
  if (!list.children.length) {
    for (const [id, count] of [
      ["rules", 3],
      ["always-list", 7],
      ["live-examples", 5],
    ]) {
      byId(id).replaceChildren(
        ...Array.from({ length: count }, () => {
          const li = element("li", "Loading…");
          li.className = "placeholder";
          return li;
        }),
      );
    }
  }
  try {
    const { rules, guide } = await api("policy?overview=1");
    if (version !== navigation || !signedIn) return;
    list.setAttribute("role", "list");
    renderGuide(guide);
    const count = rules.filter((rule) => rule.valid).length;
    byId("rule-count").textContent = count + (count === 1 ? " rule on" : " rules on");
    byId("rule-empty").hidden = rules.length > 0;
    list.replaceChildren();
    for (const action of kinds.keys()) {
      list.append(
        ruleRow(
          action,
          rules.find((rule) => rule.action === action && !rule.agentId),
        ),
      );
    }
    for (const rule of rules) {
      if (rule.agentId || !kinds.has(rule.action)) list.append(ruleRow(rule.action, rule));
    }
  } catch {
    if (version !== navigation) return;
    byId("rule-empty").hidden = true;
    byId("rule-count").textContent = "";
    byId("live-examples").replaceChildren(sectionMessage("Could not load examples. Try again below.", true));
    byId("pass-count").textContent = byId("live-count").textContent = "";
    byId("always-list").replaceChildren(sectionMessage("Could not load requests. Open Rules to try again.", true));
    list.setAttribute("role", "alert");
    list.replaceChildren(element("li", "Could not load your limits. Try again."));
    list.children[0].append(ruleButton("Try again", loadRules));
  }
}

let initialValues;
const editKey = (action, rule) => "edit-" + action.replace(".", "-") + "-" + (rule?.agentId || "all");
const values = () => JSON.stringify([byId("maximum").value, byId("daily").value]);
function discardEditor(event) {
  event?.preventDefault();
  if (busy) return;
  if (values() !== initialValues && window.confirm && !window.confirm("Discard your changes?")) return;
  closeEditor();
}
function closeEditor() {
  if (!editing) return;
  const key = editKey(editing.action, editing);
  editor.hidden = true;
  byId("sheet").close();
  editing = undefined;
  byId(key)?.focus?.();
}
byId("cancel-rule").addEventListener("click", discardEditor);

function openEditor(action, rule) {
  if (offline) return announce("Reconnect to edit your limits.", true);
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
  byId("prefix").hidden = email;
  byId("daily-label").textContent = email ? "Emails per day" : "Per day";
  daily.min = daily.step = email ? "1" : "0.01";
  daily.max = String(email ? emailCeiling : dailyCeiling);
  daily.inputMode = email ? "numeric" : "decimal";
  byId("rule-help").textContent = email
    ? `1 to ${emailCeiling} emails a day, one recipient each`
    : `Up to €${paymentCeiling} per request, €${dailyCeiling} a day`;
  max.value = rule?.maxAmountMinor == null ? "" : String(rule.maxAmountMinor / 100);
  daily.value = rule?.dailyLimitMinor == null ? "" : String(rule.dailyLimitMinor / (email ? 1 : 100));
  const presets = byId("presets");
  presets.replaceChildren();
  const choices = email
    ? [
        ["5", "", "5"],
        ["20", "", "20"],
        [String(emailCeiling), "", String(emailCeiling)],
      ]
    : [
        ["Small", "10", "50"],
        ["Medium", "30", "100"],
      ];
  for (const [name, each, total] of choices) {
    presets.append(
      ruleButton(name, () => {
        max.value = each;
        daily.value = total;
        validateRule();
      }),
    );
  }
  if (!email)
    presets.append(
      ruleButton("Custom", () => {
        max.focus();
        max.select();
      }),
    );
  if (!rule) {
    max.value = email ? "" : "10";
    daily.value = email ? "5" : "50";
  }
  validateRule();
  initialValues = values();
  byId("sheet").showModal();
}
byId("sheet").addEventListener("cancel", discardEditor);

function validateRule() {
  if (!editing) return;
  const email = editing.action === "email.send";
  const max = byId("maximum").value.replace(",", ".");
  const daily = byId("daily").value.replace(",", ".");
  const preset = email
    ? daily
    : max === "10" && daily === "50"
      ? "Small"
      : max === "30" && daily === "100"
        ? "Medium"
        : "Custom";
  for (const button of byId("presets").children)
    button.setAttribute("aria-pressed", String(button.textContent === preset));
  const money = (value, ceiling) => /^(?:\d+\.?\d{0,2}|\.\d{1,2})$/.test(value) && +value > 0 && +value <= ceiling;
  let message = "";
  if (email) {
    if (!/^\d+$/.test(daily) || +daily < 1 || +daily > emailCeiling)
      message = `Enter a whole number from 1 to ${emailCeiling}.`;
  } else if (!money(max, paymentCeiling)) message = `Enter €0.01 to €${paymentCeiling} per request.`;
  else if (!money(daily, dailyCeiling)) message = `Enter €0.01 to €${dailyCeiling} per day.`;
  else if (+daily < +max) message = "Daily limit must be at least the per-request limit.";
  byId("maximum").setAttribute("aria-invalid", String(!email && !money(max, paymentCeiling)));
  byId("daily").setAttribute("aria-invalid", String(Boolean(message) && (email || money(max, paymentCeiling))));
  if (byId("rule-error").textContent !== message) byId("rule-error").textContent = message;
  byId("rule-error").hidden = !message;
  byId("save-rule").disabled = Boolean(message) || busy || offline || leaving;
  if (message) return;
  const rule = { ...editing };
  if (!email) rule.maxAmountMinor = Math.round(Number(max) * 100);
  rule.dailyLimitMinor = email ? Number(daily) : Math.round(Number(daily) * 100);
  return rule;
}
editor.addEventListener("input", validateRule);

handle(
  "rule-form",
  async () => {
    const rule = validateRule();
    if (rule) await saveRule(rule);
  },
  "submit",
);

handle("undo", async () => {
  const rule = undoRule;
  dismissSnack();
  if (rule) await saveRule(rule);
});

async function withStepUp(path, body, message) {
  try {
    return await api(path, body);
  } catch (error) {
    if (error.code !== "step_up_required") throw error;
    announce(message);
    await signin(Boolean(credentialId), true);
    return api(path, body);
  }
}

async function saveRule(rule) {
  await withStepUp("policy", rule, "Confirm with your passkey to change automatic approvals");
  const restore = editing && editKey(rule.action, rule);
  closeEditor();
  byId("status").textContent = "";
  snack("Automatic approval saved.");
  await loadRules();
  if (restore) byId(restore)?.focus?.();
}

const filters = {
  All: () => true,
  You: (row) => row.decidedBy === "you",
  Automatic: (row) => row.decidedBy?.startsWith("Automatic:"),
  Rejected: (row) => row.status === "rejected",
  Expired: (row) => row.status === "expired",
};
let decisions = [];
let filter = "All";

let hasMore = false;
let detailId;
const detailLink = (id) => "history/" + encodeURIComponent(id);
const statusName = (status) => (status === "redeemed" ? "Used" : riskLabel(status));
function badge(status) {
  const chip = element("span", statusName(status));
  chip.className = "chip " + status;
  return chip;
}
function renderHistory() {
  const list = byId("decisions");
  list.replaceChildren();
  byId("more").hidden = !hasMore;
  const today = new Date(now());
  today.setHours(0, 0, 0, 0);
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  let previous;
  for (const row of decisions.filter(filters[filter])) {
    const date = new Date(row.decidedAt);
    const group =
      date >= today
        ? "Today"
        : date >= yesterday
          ? "Yesterday"
          : date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
    if (group !== previous) list.append(element("h2", group));
    previous = group;
    const item = element("a", "");
    item.href = "#" + detailLink(row.id);
    item.id = "record-" + row.id;
    item.className = "record";
    item.append(
      element("strong", actionTitle(row)),
      element("span", keyFact(row)),
      badge(row.status),
      element("small", clock(row.decidedAt)),
    );
    if (!["expired", "rejected"].includes(row.decidedBy))
      item.append(element("small", row.decidedBy === "you" ? "You" : row.decidedBy));
    list.append(item);
  }
  if (!list.children.length) {
    const empty = element(
      "p",
      filter === "All" ? "Your decisions will appear here." : "No matches for “" + filter + "” in these decisions.",
    );
    empty.setAttribute("role", "status");
    if (filter !== "All") empty.append(ruleButton("Show all", () => byId("filters").children[0].click()));
    list.append(empty);
  }
}

async function loadHistory(more = false) {
  const list = byId("decisions");
  const version = navigation;
  const last = decisions.at(-1);
  const page = {};
  byId("more").disabled = true;
  if (!decisions.length) {
    const loading = element("p", "Loading history…");
    loading.setAttribute("role", "status");
    list.replaceChildren(loading);
  }
  try {
    const rows = await api(
      "history" + (more && last ? "?before=" + last.decidedAt + "&beforeId=" + encodeURIComponent(last.id) : ""),
      undefined,
      page,
    );
    if (version !== navigation || !signedIn) return;
    hasMore = page.more;
    decisions = more ? decisions.concat(rows) : rows;
    renderHistory();
    byId("history-updated").textContent = "Updated " + clock(now());
    if (more && rows.length) byId("record-" + rows[0].id)?.focus?.();
  } catch (error) {
    if (version !== navigation) return;
    if (!decisions.length) list.replaceChildren();
    announce(error.message, true);
  } finally {
    byId("more").disabled = false;
  }
}
byId("more").addEventListener("click", () => loadHistory(true));
byId("refresh-history").addEventListener("click", () => loadHistory());

function relativeTime(value) {
  const delta = (value - now()) / 1000;
  const [unit, size] =
    Math.abs(delta) >= 86400
      ? ["day", 86400]
      : Math.abs(delta) >= 3600
        ? ["hour", 3600]
        : Math.abs(delta) >= 60
          ? ["minute", 60]
          : ["second", 1];
  return new Intl.RelativeTimeFormat().format(Math.round(delta / size), unit);
}

function timestamp(value) {
  const date = new Date(value);
  const time = element("time", "");
  time.dateTime = date.toISOString();
  time.append(
    element("span", date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })),
    element("small", relativeTime(value)),
  );
  return time;
}
function factNodes(rows) {
  return rows.flatMap(([name, value, format]) => {
    if (value == null) return [];
    const money = ["Amount", "Refund amount"].includes(name);
    const dd = element("dd", "");
    if (format) dd.append(format(value));
    else readable(dd, money ? localMoney(value) : String(value));
    if (money) dd.className = "amount";
    return [element("dt", name), dd];
  });
}
function fields(rows) {
  const dl = element("dl", "");
  dl.append(...factNodes(rows));
  return dl;
}
function renderDetail(row) {
  const body = byId("decision-body");
  byId("decision-title").textContent = actionTitle(row);
  const timeline = element("ol", "");
  timeline.className = "timeline";
  for (const [label, time] of [
    ["Requested", row.createdAt],
    [row.status === "redeemed" ? "Approved" : statusName(row.status), row.decidedAt],
    ["Used by agent", row.usedAt],
  ]) {
    if (time == null) continue;
    const entry = element("li", "");
    entry.append(element("strong", label), timestamp(time));
    timeline.append(entry);
  }
  const rule = row.rule;
  const rejected = row.status === "rejected";
  const resultOnly = row.status === "expired" || (rejected && row.decidedBy === "rejected");
  const who = rule
    ? rule.label + (rule.currentLabelOnly ? " (current name only)" : "")
    : row.decidedBy === "you"
      ? "You"
      : resultOnly
        ? statusName(row.status)
        : row.decidedBy;
  body.replaceChildren(
    badge(row.status),
    element("h3", "Action"),
    fields([...row.facts, ["Agent", agentLabel(row)], ["Reason", row.reason]]),
    element("h3", "Timeline"),
    timeline,
    fields([["Request expiry", row.expiresAt, timestamp]]),
    element("h3", "Decision"),
    fields([
      [rule ? "Rule" : resultOnly ? "Result" : rejected ? "Rejected by" : "Approved by", who],
      ["Reason", rejected ? [rejectReasons[row.rejectReason], row.rejectNote].filter(Boolean).join(" · ") || "None given" : null],
      ["Per request", rule?.maxAmountMinor ? euros(rule.maxAmountMinor) : null],
      [
        "Per day",
        rule?.dailyLimitMinor
          ? rule.maxAmountMinor
            ? euros(rule.dailyLimitMinor)
            : rule.dailyLimitMinor + " emails"
          : null,
      ],
      ["Live check required", row.requirePresence ? "Yes" : "No"],
      ["Live check complete", row.presenceCompleted ? "Yes" : "No"],
    ]),
    element("h3", "Approval record"),
  );
  const record = row.record;
  if (record?.id) {
    const copy = element("button", "Copy record ID · " + record.id);
    copy.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(record.id);
        byId("copied").textContent = "Copied";
      } catch {
        byId("copied").textContent = "Copy this ID by hand: " + record.id;
      }
    });
    body.append(copy);
  }
  if (!record) body.append(element("p", "No approval was issued."));
  body.append(
    fields([
      ...(record
        ? [
            ["Issued", record.issuedAt, timestamp],
            ["Valid until", record.expiresAt, timestamp],
            ["Used", record.used ? "Yes" : "No"],
          ]
        : []),
      ["Action fingerprint", row.actionFingerprint],
    ]),
  );
}
function closeDetail(event) {
  event.preventDefault();
  history.back();
}
byId("close-detail").addEventListener("click", closeDetail);
byId("decision").addEventListener("cancel", closeDetail);
async function openDetail(id) {
  const version = navigation;
  detailId = id;
  const dialog = byId("decision");
  byId("copied").textContent = "";
  byId("decision-title").textContent = "Request details";
  byId("decision-body").replaceChildren(element("p", "Loading…"));
  dialog.showModal();
  dialog.scrollTop = 0;
  try {
    const row = await api(detailLink(id));
    if (version === navigation && signedIn && detailId === id) renderDetail(row);
  } catch (error) {
    if (version !== navigation || detailId !== id) return;
    const message = element(
      "p",
      error.code === "not_found"
        ? "We couldn’t find this request. Close this view to return to History."
        : error.message,
    );
    message.setAttribute("role", "alert");
    byId("decision-body").replaceChildren(message);
  }
}

let navigation = 0;
let pendingVersion = 0;
let pendingLoaded = false;
let tab;
const deviceSheet = byId("device-sheet");
let deviceEdit;

function closeDeviceSheet(event) {
  event?.preventDefault();
  deviceSheet.close();
  deviceEdit?.trigger.focus();
  deviceEdit = undefined;
}
deviceSheet.addEventListener("cancel", closeDeviceSheet);
byId("device-cancel").addEventListener("click", closeDeviceSheet);

function editDevice(action, item, label, trigger) {
  const rename = action === "Rename";
  const unlink = action === "Unlink";
  deviceEdit = { action, item, trigger };
  byId("device-title").textContent = action + (unlink ? " companion" : " passkey") + (rename ? "" : "?");
  byId("device-name").textContent = label;
  byId("device-warning").textContent = unlink
    ? "This computer can no longer run live checks for you. Its agent key stays active."
    : rename ? "" : "You won’t be able to sign in or approve with this passkey.";
  byId("device-field").hidden = !rename;
  byId("device-label").value = rename ? item.label || "" : "";
  byId("device-label").required = rename;
  byId("device-confirm").textContent = rename ? "Save" : action;
  byId("device-confirm").className = rename ? "approve" : "approve destructive";
  deviceSheet.showModal();
  byId(rename ? "device-label" : "device-cancel").focus();
}

handle("device-form", async () => {
  const { action, item } = deviceEdit;
  const rename = action === "Rename";
  const unlink = action === "Unlink";
  const path = unlink ? "companion/unlink" : rename ? "passkey/rename" : "passkey/remove";
  const body = unlink ? { agentId: item.agentId } : { id: item.id };
  if (rename) {
    const input = byId("device-label");
    body.label = input.value.replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
    if (!body.label || [...body.label].length > 40) {
      byId("device-warning").textContent = messages.invalid_label;
      input.focus();
      return;
    }
  }
  const name = byId("device-name").textContent;
  const { trigger } = deviceEdit;
  closeDeviceSheet();
  let result;
  try {
    result = await withStepUp("devices/" + path, body, "Confirm with your passkey to update your devices");
  } catch (error) {
    if (error.name !== "NotAllowedError") throw error;
    // A cancelled passkey prompt changes nothing: reopen the same sheet so a retry is one tap.
    editDevice(action, item, name, trigger);
    if (rename) byId("device-label").value = body.label;
    announce("Cancelled. Nothing changed. Try again when ready.", true);
    return;
  }
  if (action === "Remove" && result?.signedOut) {
    signedIn = false;
    rememberCredential(undefined);
    showAccess();
    announce("Passkey removed. This browser is signed out. Sign in with another passkey.");
    return;
  }
  if (action === "Remove" && credentialId === item.id) {
    rememberCredential(undefined);
    showAccess();
  }
  byId("status").textContent = "";
  await loadDevices(unlink ? "companions" : "passkeys", rename ? item.id : undefined);
}, "submit");

function deviceRow(label, details) {
  const row = element("div", "");
  row.className = "device-row";
  const name = document.createElement("strong");
  name.textContent = label;
  row.append(name);
  for (const detail of details) row.append(element("small", detail));
  const actions = element("div", "");
  actions.className = "rule-actions";
  row.append(actions);
  return { row, actions };
}

async function loadDevices(focusGroup, focusKey) {
  const version = navigation;
  const list = byId("device-list");
  try {
    const { sessions, passkeys, companions } = await api("devices");
    if (version !== navigation || !signedIn) return;
    let restore;
    function group(id, title) {
      const heading = element("h3", title);
      heading.tabIndex = -1;
      if (focusGroup === id) restore = heading;
      list.append(heading);
    }
    function signOutButton(text, label, path, body, current) {
      const button = element("button", text);
      button.type = "button";
      button.setAttribute("aria-label", label);
      handle("device-signout", async () => {
        if (current) return signOut("devices/" + path, body);
        await api("devices/" + path, body);
        await loadDevices("sessions");
      }, "click", button);
      return button;
    }
    list.replaceChildren();
    group("sessions", "Signed-in browsers");
    for (const session of sessions) {
      const label = session.label || "Browser";
      const active = session.lastSeenAt ?? session.createdAt;
      const details = ["Last active " + (active >= now() - 5000 ? "just now" : relativeTime(active))];
      if (session.current) details.unshift("This device");
      const { row, actions } = deviceRow(label, details);
      actions.append(signOutButton("Sign out", "Sign out " + label + ", " + details.join(", "),
        "session/revoke", { id: session.id }, session.current));
      list.append(row);
    }
    if (sessions.length > 1) {
      const text = "Sign out other browsers";
      list.append(signOutButton(text, text, "sessions/revoke-others", {}));
    }
    group("passkeys", "Passkeys");
    for (const key of passkeys) {
      const created = key.createdAt == null ? "" : new Date(key.createdAt).toLocaleDateString();
      const label = key.label || (created ? "Passkey · " + created : "Passkey");
      const details = created ? ["Created " + created] : [];
      if (key.lastUsedAt != null) details.push("Last used " + relativeTime(key.lastUsedAt));
      const { row, actions } = deviceRow(label, details);
      for (const action of ["Rename", "Remove"]) {
        const button = ruleButton(action, () => editDevice(action, key, label, button));
        button.setAttribute("aria-label", action + " " + label);
        if (action === "Rename" && focusKey === key.id) restore = button;
        if (action === "Remove" && passkeys.length === 1) {
          button.disabled = true;
          const reason = element("small", "You need at least one passkey");
          reason.id = "last-passkey";
          button.setAttribute("aria-describedby", reason.id);
          row.append(reason);
        }
        actions.append(button);
      }
      list.append(row);
    }
    group("companions", "Linked companions");
    if (!companions.length) list.append(element("p", "No linked companions"));
    for (const companion of companions) {
      const { row, actions } = deviceRow(companion.name, []);
      const button = ruleButton("Unlink", () => editDevice("Unlink", companion, companion.name, button));
      button.setAttribute("aria-label", "Unlink " + companion.name);
      actions.append(button);
      list.append(row);
    }
    restore?.focus();
  } catch (error) {
    if (version === navigation && signedIn) list.textContent = error.message;
  }
}

const panels = { requests: "workspace", rules: "preferences", history: "history", settings: "options" };

// Handle tab taps directly so matching element IDs do not scroll the page.
for (const name of Object.keys(panels)) {
  byId("tab-" + name).addEventListener("click", (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    if (busy || leaving) return;
    if (dirtyReview() && !confirmDiscard()) return;
    const hash = "#" + name;
    if (location.hash !== hash) history.pushState(null, "", hash);
    return route();
  });
}

let queued = [];
function retryLine(failed) {
  const line = byId("refresh-error");
  if (failed && line.hidden) line.textContent = "Could not refresh. Retrying…";
  line.hidden = !failed;
}
function applyPending(rows) {
  queued = [];
  byId("new-requests").hidden = true;
  waiting = rows;
  pendingLoaded = true;
  renderInbox();
}
byId("new-requests").addEventListener("click", () => {
  applyPending([...queued, ...waiting]);
  byId("requests").children[0]?.focus?.();
});
byId("refresh").addEventListener("click", () => refreshPending());
async function refreshPending(background = false) {
  const version = ++pendingVersion;
  try {
    const rows = await api("pending", {});
    if (version !== pendingVersion || !signedIn) return;
    retryLine(false);
    byId("updated").textContent = "Updated " + clock(now());
    if (background) {
      // A refresh must not move a control while a pointer is down.
      if (press?.buttons && press.target?.closest?.("#requests")) return;
    }
    const added = rows.filter((row) => !waiting.some((old) => old.id === row.id));
    if (background && pendingLoaded && (waiting.length || queued.length) && added.length) {
      const remaining = waiting.filter((old) => rows.some((row) => row.id === old.id));
      if (remaining.length !== waiting.length) {
        waiting = remaining;
        renderInbox();
      }
      queued = added;
      const button = byId("new-requests");
      button.hidden = false;
      button.textContent = "Show " + added.length + (added.length === 1 ? " new request" : " new requests");
    } else if (!pendingLoaded || JSON.stringify(rows) !== JSON.stringify(waiting) || queued.length) applyPending(rows);
    updateBadge(rows.length);
  } catch (error) {
    if (version !== pendingVersion || !signedIn) return;
    if (background) retryLine(true);
    else announce(error.message, true);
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
  if (byId("live-dialog").open) closeLive();
  if (deviceSheet.open) closeDeviceSheet();
  if (rejectSheet.open) rejectSheet.close();
  byId("push-link").hidden = true;
  const initial = !tab;
  const next = location.hash.slice(1);
  const detail = next.match(/^history\/([a-zA-Z0-9_-]+)$/)?.[1];
  if (detail) {
    if (tab !== "history" && !history.state?.fromHistory) {
      history.replaceState(null, "", "#history");
      history.pushState({ fromHistory: true }, "", "#" + next);
    }
    if (tab === "history") return openDetail(detail);
  }
  if (detailId) {
    byId("decision").close();
    const row = byId("record-" + detailId);
    detailId = undefined;
    if (next === "history") {
      if (row) row.focus();
      else byId("tab-history").focus();
      return;
    }
  }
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
  tab = detail ? "history" : section ? "rules" : Object.hasOwn(panels, next) ? next : "requests";
  for (const [name, panel] of Object.entries(panels)) {
    byId(panel).hidden = name !== tab;
    byId("tab-" + name).setAttribute("aria-current", name === tab ? "page" : "false");
  }
  if (editing) closeEditor();
  approval.configure(false);
  hideBrowserRecovery();
  byId("retry-action").hidden = true;
  byId("status").textContent = "";
  byId("review").hidden = true;
  if (countdown) clearInterval(countdown);
  reviewed = proposal = token = undefined;
  linkedChallengePending = false;
  preparing = undefined;
  proposalId = id;
  updateControls();
  byId("loading-review").hidden = true;
  retryLine(false);
  window.scrollTo(0, 0);
  const heading = byId(panels[tab]).querySelector?.("h1");
  if (!initial && heading && !id && !detail) {
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
  }
  if (tab === "rules") {
    byId("guide-consent").textContent = consentText;
    byId("guide-summary").replaceChildren(
      ...Array.from(byId("camera-summary").children, (line) => line.cloneNode(true)),
    );
    await loadRules();
    if (section && version === navigation && signedIn) focusRuleSection(next);
    return;
  }
  if (tab === "history") {
    byId("filters").replaceChildren(
      ...Object.keys(filters).map((name) => {
        const button = ruleButton(name, () => {
          filter = name;
          for (const chip of byId("filters").children) chip.setAttribute("aria-pressed", String(button === chip));
          renderHistory();
        });
        button.setAttribute("aria-pressed", String(name === filter));
        return button;
      }),
    );
    if (offline && decisions.length) return renderHistory();
    if (detail) void openDetail(detail);
    return loadHistory();
  }
  if (tab === "settings") return loadDevices();
  if (tab !== "requests") return;
  byId("inbox").hidden = false;
  if (pendingLoaded) renderInbox();
  if (offline) return;
  // Fetch the full proposal immediately, independently of the feed.
  const refresh = refreshPending();
  if (id) {
    byId("loading-review").hidden = false;
    try {
      await review();
    } catch (error) {
      if (version === navigation) announce(error.message, true);
    }
    if (version === navigation) byId("loading-review").hidden = true;
    updateControls();
  }
  await refresh;
}

let polling = false;
async function openPending() {
  if (!polling)
    setInterval(() => {
      if (!signedIn || document.hidden || tab !== "requests") return;
      waiting.forEach((row, index) => {
        const button = byId("requests").children[index];
        if (button) tickCard(row, button, button.children[4], button.children[5]);
      });
    }, 1000);
  await route();
  if (signedIn && tab !== "requests") await refreshPending();
  if (!signedIn) return;
  await restoreAlerts().catch(() => {});
  updateControls();
  if (polling) return;
  polling = true;
  const reviewing = () =>
    signedIn &&
    !busy &&
    !offline &&
    !document.hidden &&
    tab === "requests" &&
    !byId("review").hidden &&
    proposalId &&
    reviewed?.status === "pending";
  setInterval(() => {
    if (!signedIn || busy || offline || document.hidden || tab !== "requests") return;
    if (byId("review").hidden) return refreshPending(true);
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
  const resume = () => {
    if (document.hidden || busy || !signedIn || offline || tab !== "requests") return;
    if (reviewing()) void pollReview();
    else void refreshPending(true);
  };
  document.addEventListener("visibilitychange", resume);
  window.addEventListener("focus", resume);
}

// Guard native button activation even when a drag ends inside its starting target.
let press, pressedId;
window.addEventListener(
  "pointerdown",
  (event) => {
    press = event;
    pressedId = undefined;
  },
  true,
);
window.addEventListener(
  "pointerup",
  () => {
    if (press) press = undefined;
  },
  true,
);
window.addEventListener(
  "pointercancel",
  () => {
    press = null;
  },
  true,
);
window.addEventListener(
  "pointermove",
  (event) => {
    if (
      press &&
      press.pointerId === event.pointerId &&
      Math.hypot(event.clientX - press.clientX, event.clientY - press.clientY) > 12
    )
      press = null;
  },
  true,
);
window.addEventListener(
  "click",
  (event) => {
    if (press === null && event.detail) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  },
  true,
);

function gesture(node, direction, callback) {
  let start;
  node.addEventListener("pointerdown", (event) => {
    if (busy || offline || event.isPrimary === false) return;

    if (direction === "pull" && (window.scrollY > 0 || node.scrollTop > 0)) return;
    start = event;
  });
  node.addEventListener("pointercancel", () => {
    start = undefined;
    byId("spinner").hidden = true;
  });
  node.addEventListener("pointermove", (event) => {
    if (!start || event.pointerId !== start.pointerId) return;
    const x = event.clientX - start.clientX;
    const y = event.clientY - start.clientY;
    const vertical = y > Math.abs(x);
    if (direction === "pull") byId("spinner").hidden = !vertical || y < 18;
    if (vertical && y > 70) {
      start = undefined;
      return callback();
    }
  });
  node.addEventListener("pointerup", () => {
    if (start) byId("spinner").hidden = true;
    start = undefined;
  });
}

gesture(byId("grip"), "down", discardEditor);
for (const [id, refresh] of [
  ["inbox", refreshPending],
  ["history", loadHistory],
]) {
  const allowPull = () => {
    byId(id).className = window.scrollY > 0 ? "" : "pullable";
  };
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
  try {
    if ((supportsAlerts || ios) && !subscription && !localStorage.getItem("pg.alerts.offered")) {
      byId("opt-in").hidden = false;
      byId("enable-alerts").hidden = !supportsAlerts;
      byId("opt-help").textContent = supportsAlerts
        ? "Turn on alerts for this device."
        : "Choose Share, then Add to Home Screen. Open PulseGate there to enable alerts.";
      localStorage.setItem("pg.alerts.offered", "1");
    }
  } catch {
    /* Storage is optional. */
  }
}

async function signin(remembered, refreshing = false) {
  requirePasskey("get");
  const { id, options } = await api("session/start", remembered ? { credentialId } : {});
  const passkey = await navigator.credentials.get({
    publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options),
  });
  const result = await api("session/finish", { id, response: passkey.toJSON() });
  if (refreshing) return rememberCredential(result.credentialId);
  await enterAccount(result.credentialId);
  if (signedIn) void refreshIdentity();
}
handle("signin", () => signin(Boolean(credentialId)));
handle("remembered", () => signin(false));
handle("reauthenticate", () => signin(false));
async function signOut(path, body) {
  if (subscription) {
    try {
      await api("push/unsubscribe", { endpoint: subscription.endpoint });
    } catch {
      /* Still end the session. */
    }
    try {
      await subscription.unsubscribe();
    } catch {
      /* Sign out even if push is unavailable. */
    }
  }
  await api(path, body);
  await updateBadge(0);
  location.reload();
}
handle("signout", () => signOut("session/end", {}));

byId("show-invite").addEventListener("click", () => {
  byId("enrollment").hidden = false;
  byId("show-invite").hidden = true;
  byId("signin").className = "quiet";
  byId("show-invite").setAttribute("aria-expanded", "true");
  byId("invite").focus();
});

byId("cancel-invite").addEventListener("click", () => {
  invite = null;
  showAccess();
  byId("show-invite").setAttribute("aria-expanded", "false");
  if (signedIn) void openPending();
  else byId("show-invite").focus();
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
  const passkey = await navigator.credentials.create({
    publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options),
  });
  const enrollment = await api("enroll/finish", { invite, id, response: passkey.toJSON() });
  await enterAccount(enrollment.credentialId);
  if (signedIn) void refreshIdentity();
}
handle("enrollment", enroll, "submit");

function updateExpiry() {
  if (reviewed?.status !== "pending") return;
  const seconds = Math.max(0, Math.ceil((reviewed.expiresAt - now()) / 1000));
  byId("expiry").textContent = seconds
    ? "Expires in " + Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0")
    : "";
  if (!seconds && !busy) {
    clearInterval(countdown);
    reviewed.status = "expired";
    approval.configure(false);
    removeReviewed();
    hideBrowserRecovery();
    byId("enrollment").hidden = true;
    proposal = undefined;
    showOutcome();
    updateControls();
  }
}

// Catalog amounts are positive integer cents, capped at €10,000.
function amountWords(minor) {
  const units =
    "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(
      " ",
    );
  const tens = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
  function words(n) {
    if (n < 20) return units[n];
    if (n < 100) return tens[Math.floor(n / 10)] + (n % 10 ? "-" + units[n % 10] : "");
    const scale = n < 1000 ? 100 : 1000;
    return (
      words(Math.floor(n / scale)) +
      (scale === 100 ? " hundred" : " thousand") +
      (n % scale ? " " + words(n % scale) : "")
    );
  }
  const euros = Math.floor(minor / 100);
  const cents = minor % 100;
  if (!euros) return words(cents) + (cents === 1 ? " cent" : " cents");
  return (
    words(euros) +
    (euros === 1 ? " euro" : " euros") +
    (cents ? " and " + words(cents) + (cents === 1 ? " cent" : " cents") : "")
  );
}

const irreversible = new Set(["data.delete", "email.send", "payments.refund"]);

function needsHold(item) {
  return (
    irreversible.has(item.tool) ||
    item.risk === "critical" ||
    item.requirePresence ||
    item.args?.amountMinor >= item.maxPayment
  );
}

function reviewReason({ tool, args, requirePresence, maxPayment, automaticLimit }) {
  if (tool === "data.delete") return "You always review requests to delete data.";
  if (args?.amountMinor >= maxPayment) {
    const position = args.amountMinor === maxPayment ? "At" : "Over";
    return `${position} ${euros(maxPayment)}: PulseGate asks for a live check`;
  }
  if (args?.amountMinor > automaticLimit) {
    return `Over your ${euros(automaticLimit)} automatic limit`;
  }
  if (tool === "deploy.production") return "You always review changes to a live service.";
  if (tool === "access.grant") return "You always review requests for access.";
  if (tool === "shell.command") return "You always review commands before they run.";
  if (tool === "email.send" && args?.recipientsCount > 1) return "You always review emails to more than one person.";
  return requirePresence ? "This request needs a live check." : "No rule approved this request.";
}

// Collapse only the exact payment catalog copy. Keep custom warnings, account
// instructions and mismatched summaries intact, including after a live refresh.
function paymentHeading(item) {
  const { amountMinor, currency, recipient } = item.args ?? {};
  if (item.tool !== "payments.send" || currency !== "EUR" ||
      !Number.isSafeInteger(amountMinor) || !recipient ||
      !item.facts?.some(([key, value]) => key === "Recipient" && value === recipient)) return;
  const amount = item.facts.find(([key]) => key === "Amount")?.[1];
  if (typeof amount === "string" && localMoney(amount) === euros(amountMinor) &&
      actionSummary(item) === `Send ${amount} to ${recipient}`) return amount;
}

function consequenceText(item) {
  const payment = paymentHeading(item);
  if (payment && isSimulated(item) && !item.waitingFor &&
      item.consequence === `${payment} will be sent to ${item.args.recipient}. Test only. No money moves.`)
    return "Test only. No money moves.";
  return (
    (irreversible.has(item.tool) ? "This cannot be undone. " : "") +
    (item.consequence || "").replace("This deletion cannot be undone. ", "") +
    (item.waitingFor
      ? " " + accountHint
      : item.requirePresence && !item.presenceReady
        ? liveAvailable ? " A live check comes first." : " A live check on your computer comes first."
        : "")
  );
}

function setFirstPayment(first) {
  byId("first-payment").hidden = !first;
  approval.requireRecipient(first);
}

function setReviewSimulation(simulated) {
  // A hidden element referenced by aria-describedby can still be read aloud.
  for (const id of ["review-simulated", "reject-simulated"]) {
    const label = byId(id);
    label.hidden = !simulated;
    label.textContent = simulated ? "Simulated" : "";
  }
}

function reviewAction(item) {
  const amount = item.args?.amountMinor;
  const deletion = item.tool === "data.delete";
  byId("review-id").textContent = "Request #" + proposalId.slice(-6) + " · " + agentLabel(item);
  setReviewSimulation(isSimulated(item));
  const payment = paymentHeading(item);
  byId("payment-kind").hidden = !payment;
  byId("title").setAttribute("aria-describedby", payment ? "payment-kind review-simulated facts" : "review-simulated");
  readable(byId("title"), payment ? euros(amount) : localMoney(actionSummary(item)));
  byId("facts").replaceChildren(...factNodes(payment
    ? item.facts.filter(([name, value]) => name !== "Amount" || value !== payment)
    : item.facts));
  byId("amount-words").textContent = amount ? amountWords(amount) : "";
  const first = item.tool === "payments.send" && item.firstPayment === true && Boolean(item.args?.recipient?.trim());
  setFirstPayment(first);
  byId("requester").textContent = item.agentName === "executor" ? "Requested by an AI agent" : "Requested by " + agentName(item);
  byId("reason").hidden = false;
  byId("reason").textContent = item.reason ? "Reason: " + item.reason : "The agent gave no reason.";
  const why = reviewReason(item);
  byId("why").textContent = why === "This request needs a live check." && presenceState(item) ? "" : why;
  byId("consequences").textContent = consequenceText(item);
  byId("delete-confirm").hidden = !deletion;
  byId("delete-target").value = "";
  byId("delete-label").textContent = deletion ? "Type " + item.args?.resource + " to confirm deletion" : "";
  byId("typed-approve").className = deletion ? "approve destructive" : "approve";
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

  if (reviewed.status !== "pending") removeReviewed();
  clearInterval(countdown);
  reviewAction(reviewed);
  byId("risk").textContent = riskLabel(reviewed.risk);
  byId("risk").className = "risk " + reviewed.risk;
  byId("summary").textContent = reviewed.summary;
  byId("camera-consent").hidden = !reviewed.requirePresence;
  byId("camera-consent").open = false;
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
    byId("title").focus({ preventScroll: true });
    if (!signedIn) showBrowserRecovery();
    countdown = setInterval(updateExpiry, 1000);
    updateExpiry();
  } else {
    showOutcome();
  }
}

async function pollReview() {
  const current = reviewed;
  if (!current || busy) return;
  const result = await api("proposal", { id: proposalId }).catch(() => null);
  if (signedIn && current === reviewed) retryLine(!result);
  if (busy || leaving || current !== reviewed || current.status !== "pending") return;
  if (!result) return;
  if (result.status === "pending") {
    if (
      result.presenceReady !== current.presenceReady ||
      result.presenceExpired !== current.presenceExpired ||
      Boolean(result.waitingFor) !== Boolean(current.waitingFor)
    ) {
      reviewed = {
        ...current,
        presenceReady: result.presenceReady,
        presenceExpired: result.presenceExpired,
        waitingFor: result.waitingFor,
      };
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

let resultId;
function showResult(item, id, title) {
  if (resultId !== id) byId("result-time").textContent = "";
  resultId = id;
  byId("result").hidden = false;
  if (byId("outcome").textContent !== title) byId("outcome").textContent = title;
  const approved = item.status === "approved";
  const valid = item.receiptExpiresAt;
  const note = approved
    ? valid
      ? valid > now()
        ? "Valid until " + clock(valid) + ", one use."
        : "This approval has expired."
      : "The agent can use this approval once."
    : item.status === "redeemed"
      ? "The agent used this approval."
      : "The agent cannot run this request.";
  byId("result-simulated").hidden = !isSimulated(item);
  const reason = item.status === "rejected" && Object.hasOwn(rejectReasons, item.rejectReason)
    ? rejectReasons[item.rejectReason] : "";
  readable(byId("result-info"), agentName(item) + " · " + localMoney(actionSummary(item)));
  byId("result-note").textContent = reason ? reason + ". " + note : note;
  byId("result-detail").href = "#" + detailLink(id);
  byId("result").className = "panel " + item.status;
  navigator.serviceWorker
    ?.getRegistration?.()
    .then((reg) => reg?.getNotifications?.({ tag: id }))
    .then((notes) =>
      notes?.forEach((note) => {
        note.close();
      }),
    )
    .catch(() => {});
}
async function enrichResult(id) {
  try {
    const detail = await api(detailLink(id));
    if (resultId !== id || !signedIn) return;
    const who =
      detail.status === "approved" || detail.status === "redeemed"
        ? " by " + (detail.rule?.label || detail.decidedBy)
        : "";
    showResult({ ...detail, receiptExpiresAt: detail.record?.expiresAt }, id, statusName(detail.status));
    byId("result-time").textContent =
      (detail.status === "redeemed" ? "Approved" : statusName(detail.status)) + who + " at " + clock(detail.decidedAt);
  } catch {
    /* Keep the confirmed result when history is unavailable. */
  }
}
function showOutcome() {
  approval.configure(false);
  hideBrowserRecovery();
  byId("review").hidden = true;
  if (signedIn) {
    byId("inbox").hidden = false;
    showResult(reviewed, proposalId, statusName(reviewed.status));
    void enrichResult(proposalId);

    history.replaceState(null, "", "#requests");
    proposalId = undefined;
    renderInbox();
    window.scrollTo(0, 0);
  } else announce((isSimulated(reviewed) ? "Simulated · " : "") + statusName(reviewed.status));
}
async function reconcile(error) {
  const item = reviewed;
  const result = await api("proposal", { id: proposalId }).catch(() => null);
  if (!signedIn || reviewed !== item) return;
  if (result && result.status !== "pending") {
    reviewed = result;
    clearInterval(countdown);
    removeReviewed();
    showOutcome();
    return;
  }
  if (!result && error.code === "approval_unavailable") {
    byId("review").hidden = true;
    clearInterval(countdown);
    reviewed = undefined;
    removeReviewed();
  }
  announce(result ? error.message : "We couldn’t confirm the decision. Check History before trying again.", true);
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
  setReviewSimulation(true);
  byId("review-id").textContent = "Practice";
  byId("payment-kind").hidden = true;
  byId("title").setAttribute("aria-describedby", "review-simulated");
  setFirstPayment(false);
  approval.configure(true, 490000);
  byId("typed-approve").className = byId("approve").className = "approve";
  byId("delete-confirm").hidden = byId("camera-consent").hidden = true;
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

handle(
  "access",
  async () => {
    await begin();
    if (credentialId) {
      byId("account").hidden = byId("welcome").hidden = true;
      byId("workspace").hidden = byId("options").hidden = false;
      byId("profile").hidden = true;
    }
    if (credentialId) await restoreAlerts().catch(() => {});
  },
  "submit",
);
handle("practice", begin);
handle("again", begin);
byId("use-hold").addEventListener("click", () => approval.collapse());
const approval = handle("approve", async (typed) => {
  requirePasskey("get");
  if (proposalId) {
    if (needsHold(reviewed)) {
      if (!proposal || proposal.expiresAt <= now()) {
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
    passkey = await navigator.credentials.get({
      publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(proposal.options),
    });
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
  if (approval.missingRecipient()) {
    linkedChallengePending = false;
    return announce("Approval cancelled: confirm you recognise the recipient.", true);
  }
  ({ token } = await api("approval/finish", { id: proposal.id, response: passkey.toJSON() }));
  linkedChallengePending = false;
  proposal = undefined;
  vibrate();
  if (proposalId) return finishDecision(true);
  announce("Approved. You can run this practice request once.");
});

const rejectSheet = byId("reject-sheet");
const rejectNote = byId("reject-note");
const reasonInputs = Object.entries(rejectReasons).map(([code, text]) => {
  const radio = document.createElement("input");
  radio.type = "radio";
  radio.name = "reason";
  radio.value = code;
  const label = document.createElement("label");
  label.append(radio, element("span", text));
  byId("reject-reasons").append(label);
  return radio;
});
function countNote() {
  const remaining = 200 - rejectNote.value.length;
  byId("reject-count").textContent = rejectNote.value.length + " / 200";
  byId("reject-remaining").textContent = remaining > 20 ? "" : remaining <= 0 ? "Character limit reached."
    : remaining + (remaining === 1 ? " character left." : " characters left.");
}
rejectNote.addEventListener("input", countNote);
// A sticky decision bar can cover a focused control inside the viewport.
for (const id of ["recognise-recipient", "wrong-recipient"]) {
  const control = byId(id);
  control.addEventListener("focus", () => {
    if (
      control.matches(":focus-visible") &&
      control.getBoundingClientRect().bottom > byId("reject").getBoundingClientRect().top - 16
    ) {
      control.scrollIntoView({ block: "center" });
    }
  });
}
byId("recognise-recipient").addEventListener("change", updateControls);
let rejectOpener;
byId("wrong-recipient").addEventListener("click", () => openReject("wrong_recipient"));
byId("reject").addEventListener("click", () => openReject());
function openReject(reason) {
  if (byId("reject").hidden || byId("reject").disabled) return;
  readable(byId("reject-summary"), proposalId && reviewed ? localMoney(actionSummary(reviewed)) : byId("title").textContent);
  rejectOpener = byId(reason === "wrong_recipient" ? "wrong-recipient" : "reject");
  for (const radio of reasonInputs) radio.checked = radio.value === reason;
  rejectNote.value = "";
  countNote();
  rejectSheet.showModal();
  (reasonInputs.find((radio) => radio.checked) ?? reasonInputs[0]).focus();
}
function closeReject() {
  rejectSheet.close();
  const reject = byId("reject");
  if (byId("review").hidden) {
    const heading = byId(signedIn ? "inbox" : "welcome").querySelector("h1");
    heading.tabIndex = -1;
    heading.focus();
  } else if (reject.hidden || reject.disabled) byId("title").focus();
  else if (rejectOpener && rejectOpener !== reject && !rejectOpener.hidden && !rejectOpener.disabled && !byId("recipient-check").hidden)
    rejectOpener.focus();
  else reject.focus();
}
rejectSheet.addEventListener("cancel", closeReject);
byId("cancel-reject").addEventListener("click", closeReject);
handle("reject", async () => {
  const reason = reasonInputs.find((radio) => radio.checked)?.value;
  const note = rejectNote.value.trim() || undefined;
  if (proposalId && reviewed?.requirePresence) await api("approval/reject", { proposalId, reason, note });
  else {
    if (proposalId) await startLinked();
    await api("approval/reject", { id: proposal.id, reason, note });
  }
  linkedChallengePending = false;
  proposal = token = undefined;
  vibrate();
  if (proposalId) return finishDecision(false, reason);
  announce("Rejected. The practice request did not run.");
}, "submit", "reject-form");

handle("redeem", async () => {
  await api("redeem", { token });
  token = undefined;
  announce("The practice request ran in simulation. No money moved.");
});

async function refreshIdentity() {
  try {
    const session = await api("session");
    if (signedIn && session.name) byId("identity").textContent = "Signed in as " + session.name;
  } catch {
    /* The account is still usable without the name. */
  }
}
async function loadSession() {
  const response = await fetch("/api/session", { cache: "no-store" });
  if (!response.ok) throw new Error();
  const status = await response.json();
  byId("identity").textContent = status.name ? "Signed in as " + status.name : "";
  keyPathEnabled = status.keyPathEnabled;
  signedIn = status.signedIn;
  showAccess();
  // A request is readable only by its approver's session: a push opened while signed out waits for sign-in,
  // and enterAccount then routes back to the same #approve= card.
  if (!signedIn && proposalId && !invite) announce(messages.sign_in_required);
  if (signedIn && !invite) await openPending();
  updateControls();
}
if (!offline)
  loadSession().catch(() => {
    byId("boot").hidden = true;
    announce("We couldn’t check your sign-in. Reload to try again.", true);
    byId("retry-session").hidden = false;
  });
else byId("boot").hidden = true;
byId("retry-session").addEventListener("click", () => location.reload());
updateConnection();

// Fetch only the challenge during a hold. Never resume WebAuthn from a promise.
function holdAgain() {
  announce("The passkey request isn’t ready yet. Hold again to approve.", true);
}

function prepareApproval() {
  if (!proposalId || proposal?.expiresAt > now()) return;
  const version = navigation;
  return startLinked().then(
    () => version === navigation && proposal?.expiresAt > now(),
    (error) => {
      if (version === navigation && reviewed?.status === "pending") {
        if (error.code === "approval_unavailable") void reconcile(error);
        else announce(error.message, true);
      }
      return false;
    },
  );
}

async function startLinked() {
  if (proposal && proposal.expiresAt > now()) return;
  if (preparing) return preparing;
  const version = navigation;
  const started = now();
  preparing = api("approval/start", { credentialId, proposalId })
    .then((result) => {
      if (version !== navigation || reviewed?.status !== "pending") return;
      proposal = result;
      proposal.expiresAt = Math.min(result.expiresAt ?? started + 120000, reviewed.expiresAt);
    })
    .finally(() => {
      if (version === navigation) preparing = undefined;
    });
  return preparing;
}
