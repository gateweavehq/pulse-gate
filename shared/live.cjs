function openLive(origin, key, id) {
  const url = new URL("/staging/agents/approval-live/" + encodeURIComponent(id), origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return new WebSocket(url, { headers: { Authorization: `Bearer ${key}` } });
}

function liveStatus(data) {
  try {
    const message = JSON.parse(data);
    if (message.type === "cf_agent_state" &&
      ["pending", "approved", "redeemed", "rejected", "expired"].includes(message.state?.status)) {
      return message.state.status;
    }
  } catch { /* Ignore unrelated frames. */ }
}

module.exports = { openLive, liveStatus };
