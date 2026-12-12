function openLive(origin, key, id, binding = "approval-live") {
  const url = new URL("/staging/agents/" + binding + "/" + encodeURIComponent(id), origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return new WebSocket(url, { headers: { Authorization: `Bearer ${key}` } });
}

function liveState(data) {
  try {
    const message = JSON.parse(data);
    if (message.type === "cf_agent_state") return message.state;
  } catch { /* Ignore unrelated frames. */ }
}

function liveStatus(data) {
  const status = liveState(data)?.status;
  if (["pending", "approved", "redeemed", "rejected", "expired"].includes(status)) return status;
}

module.exports = { openLive, liveState, liveStatus };
