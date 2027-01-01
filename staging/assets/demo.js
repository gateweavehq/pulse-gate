// One visitor, one demo request. The link's code stands in the fragment and goes only to this origin.
const $ = id => document.getElementById(id);
const code = location.hash.slice(1);
const stored = "pulsegate-demo-passkey";
const ends = {
  approved: ["Approved", "Your approval was signed for exactly these details. Go back to the page you came from."],
  declined: ["Declined", "Nothing was approved. Go back to the page you came from."],
  expired: ["This request has ended", "A request is open for two minutes. Go back and start again."],
  link_unknown: ["This link does not work", "Open the newest link from the page you came from."],
  demo_closed: ["The demo is closed", "No approvals can be given right now."],
};
let timer;

async function api(path, body = {}) {
  const response = await fetch("/api/demo/" + path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code, ...body }),
  });
  const answer = await response.json().catch(() => ({ error: "unavailable" }));
  if (!response.ok) throw Object.assign(new Error(answer.error), { code: answer.error });
  return answer;
}

function finish(state) {
  clearInterval(timer);
  $("request").hidden = true;
  $("privacy").hidden = state !== "approved";
  [$("title").textContent, $("lead").textContent] = ends[state];
  $("title").focus();
}

function busy(on, message = "") {
  $("approve").disabled = $("decline").disabled = on;
  $("lead").textContent = message;
}

const saved = () => { try { return localStorage.getItem(stored); } catch { return null; } };
const save = id => { try { if (id) localStorage.setItem(stored, id); else localStorage.removeItem(stored); } catch { /* One more passkey next time. */ } };

async function createPasskey() {
  busy(true, "Create a passkey for this demo on your device.");
  const { options } = await api("passkey/start");
  const passkey = await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options) });
  const { credentialId } = await api("passkey/finish", { response: passkey.toJSON() });
  save(credentialId);
  return credentialId;
}

async function approve() {
  try {
    let credentialId = saved();
    let started = credentialId && await api("approve/start", { credentialId }).catch(error => {
      if (error.code !== "passkey_unknown") throw error;
      save(null);
      return null;
    });
    if (!started) {
      credentialId = await createPasskey();
      started = await api("approve/start", { credentialId });
    }
    busy(true, "Confirm with your fingerprint, face or PIN.");
    const passkey = await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(started.options) });
    await api("approve/finish", { response: passkey.toJSON() });
    finish("approved");
  } catch (error) { await failed(error); }
}

async function decline() {
  try {
    busy(true);
    await api("decline");
    finish("declined");
  } catch (error) { await failed(error); }
}

async function failed(error) {
  if (ends[error.code]) return finish(error.code);
  if (error.code === "request_closed") return load();
  // A dismissed prompt is no decision. The person can try again until the time is up.
  busy(false, error.name === "NotAllowedError" ? "Your device did not confirm it. Nothing was approved. You can try again."
    : error.code === "busy" ? "Too many tries from your network. Wait a minute." : "That did not work. Nothing was approved. You can try again.");
}

async function load() {
  try {
    const answer = await api("open");
    if (answer.status !== "pending") return finish(answer.status);
    $("title").textContent = "Approve this booking?";
    $("lead").textContent = "An AI agent asks to book this. It can only do it if you approve.";
    $("facts").replaceChildren(...answer.view.facts.flatMap(([name, value]) =>
      [Object.assign(document.createElement("dt"), { textContent: name }), Object.assign(document.createElement("dd"), { textContent: value })]));
    $("consequence").textContent = answer.view.consequence;
    $("request").hidden = false;
    $("approve").disabled = $("decline").disabled = false;
    // Counted on this device's own clock, from the time the server says is left.
    const end = performance.now() + answer.expiresAt - answer.now;
    clearInterval(timer);
    const tick = () => {
      const left = Math.ceil((end - performance.now()) / 1000);
      if (left <= 0) return finish("expired");
      $("left").textContent = `Open for ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
    };
    timer = setInterval(tick, 1000);
    tick();
    if (!globalThis.PublicKeyCredential?.parseCreationOptionsFromJSON) {
      $("approve").disabled = true;
      $("lead").textContent = "This browser cannot use passkeys here. Open the link on your phone instead.";
    }
  } catch (error) {
    if (ends[error.code]) return finish(error.code);
    $("title").textContent = "The request did not open";
    $("lead").textContent = "Check your connection, then reload this page.";
  }
}

$("approve").addEventListener("click", approve);
$("decline").addEventListener("click", decline);
addEventListener("hashchange", () => location.reload());
load();
