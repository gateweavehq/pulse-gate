export async function sandboxPayment(key: string | undefined, id: string, agentId: string, args: { amountMinor: number; recipient: string }) {
  if (!key) return {};
  if (!/^(rk|sk)_test_/.test(key)) {
    console.warn("stripe live key refused");
    return {};
  }
  try {
    const response = await fetch("https://api.stripe.com/v1/payment_intents", {
      method: "POST", redirect: "manual",
      headers: { Authorization: "Bearer " + key, "Idempotency-Key": "pulsegate-" + id, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        amount: String(args.amountMinor), currency: "eur", payment_method: "pm_card_visa", confirm: "true",
        "automatic_payment_methods[enabled]": "true", "automatic_payment_methods[allow_redirects]": "never",
        description: "PulseGate approved payment to " + args.recipient, "metadata[proposal_id]": id, "metadata[agent_id]": agentId,
      }),
    });
    if (!response.ok) return { stripeError: String(response.status) };
    const data = await response.json() as { id?: string; status?: string };
    if (typeof data.id !== "string" || !/^pi_[A-Za-z0-9_]+$/.test(data.id) || data.id.includes(key) || data.status !== "succeeded") {
      return { stripeError: "invalid_response" };
    }
    return { stripePaymentIntent: data.id, stripeStatus: data.status };
  } catch {
    return { stripeError: "request_failed" };
  }
}
