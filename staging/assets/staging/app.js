const byId = id => document.getElementById(id);
const buttons = ["enroll", "begin", "approve", "reject", "redeem"].map(byId);
const messages = {
  unauthorized: "Check your staging access key.",
  enrollment_expired: "Registration expired. Register the passkey again.",
  approval_unavailable: "This action is no longer available. Review a new test action.",
  receipt_refused: "The approval expired, was already used, or could not be verified.",
  passkey_refused: "The device passkey could not be registered.",
  passkey_or_approval_refused: "The device could not verify this approval.",
};
let credentialId;
let proposal;
let token;

async function api(endpoint, body) {
  const response = await fetch("/staging/api/" + endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + byId("access-key").value },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(messages[result.error] ?? "Staging is unavailable. Try again.");
  return result;
}

function updateControls(busy = false) {
  buttons.forEach(button => { button.disabled = busy; });
  if (busy) return;
  byId("begin").disabled = !credentialId;
  byId("approve").disabled = !proposal;
  byId("reject").disabled = !proposal;
  byId("redeem").disabled = !token;
}

function handle(id, callback) {
  byId(id).addEventListener("click", async () => {
    updateControls(true);
    try {
      await callback();
    } catch (error) {
      byId("status").textContent = error.name === "NotAllowedError" ? "Passkey request cancelled or timed out." : error.message;
    } finally {
      updateControls();
    }
  });
}

handle("enroll", async () => {
  if (!window.PublicKeyCredential?.parseCreationOptionsFromJSON || !PublicKeyCredential.parseRequestOptionsFromJSON) {
    throw new Error("Open this page in a current browser with passkey support.");
  }
  const { id, options } = await api("enroll/start", {});
  const passkey = await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options) });
  ({ credentialId } = await api("enroll/finish", { id, response: passkey.toJSON() }));
  proposal = token = undefined;
  byId("review").hidden = true;
  byId("status").textContent = "Passkey registered. Review the test action.";
});

handle("begin", async () => {
  proposal = await api("approval/start", { credentialId });
  token = undefined;
  byId("summary").textContent = proposal.summary;
  byId("review").hidden = false;
  byId("status").textContent = "Review the amount and recipient before approving.";
});

handle("approve", async () => {
  const passkey = await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(proposal.options) });
  ({ token } = await api("approval/finish", { id: proposal.id, response: passkey.toJSON() }));
  proposal = undefined;
  byId("status").textContent = "Passkey approved the test action. The one-time approval is ready.";
});

handle("reject", async () => {
  await api("approval/reject", { id: proposal.id });
  proposal = token = undefined;
  byId("status").textContent = "Rejected. The test action did not run.";
});

handle("redeem", async () => {
  await api("redeem", { token });
  token = undefined;
  byId("status").textContent = "Approval redeemed. The test action ran in simulation.";
});
