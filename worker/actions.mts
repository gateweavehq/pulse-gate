import { isRisky } from "../integrations/claude-code/patterns.mjs";
import * as v from "valibot";

// scripts/seed-local.mjs loads this file as it is, so it imports no other .mts module: these two
// are also in schema.mts. Zod's object refuses null and arrays; its `.min()`/`.max()` on a text
// count code points, a lone surrogate as one.
const isObject = (input: unknown): input is Record<string, unknown> =>
  typeof input === "object" && input !== null && !Array.isArray(input);
function codePointLength(text: string) {
  let count = text.length;
  for (let i = 0; i < text.length - 1; i++) {
    if ((text.charCodeAt(i) & 0xfc00) === 0xd800 && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      count--;
      i++;
    }
  }
  return count;
}
const length = (min: number, max: number) => v.check((text: string) => { const n = codePointLength(text); return n >= min && n <= max; });
const email = v.pipe(v.string(), length(0, 254), v.regex(/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/), v.description("an email address"));
// Zod's `.int()` means a safe integer, and its number refuses ±Infinity.
const integer = (max: number) => v.pipe(v.number(), v.safeInteger(), v.minValue(1), v.maxValue(max), v.description(`an integer from 1 to ${max}`));
const amountMinor = integer(1_000_000);
const currency = v.literal("EUR");
const money = (minor: number) => "€" + (minor / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const count = (n: number) => n.toLocaleString("en-US");

interface Presentation {
  summary: string;
  facts: [string, string][];
  consequence: string;
  risk: "medium" | "high" | "critical";
}

type Fields = Record<string, v.GenericSchema>;

// The same detail the Zod schema's first problem gave: Zod 4.6.7 checks the declared fields in
// order, then names unknown keys; a literal or an option list names its values.
export function define<const F extends Fields>(title: string, fields: F, describe: (args: { [K in keyof F]: v.InferOutput<F[K]> }) => Presentation, simulated = true) {
  return (args: unknown) => {
    // Only use catalog field names and constraints. Unknown keys can contain private input.
    if (!isObject(args)) return { view: null, detail: "args must be an object" };
    for (const [field, schema] of Object.entries(fields)) {
      if (v.is(schema, args[field])) continue;
      const values = "options" in schema ? schema.options as string[] : "literal" in schema ? [schema.literal as string] : null;
      return { view: null, detail: `${field} must be ${values ? values.join(" or ") : v.getDescription(schema)}` };
    }
    for (const key in args) if (!Object.hasOwn(fields, key)) return { view: null, detail: "unexpected action arguments" };
    const view = describe(Object.fromEntries(Object.keys(fields).map(field => [field, args[field]])) as { [K in keyof F]: v.InferOutput<F[K]> });
    const summary = view.summary + (simulated ? " (test only)" : "");
    return { view: { ...view, title, summary } };
  };
}

const catalog = {
  "shell.command": define("Run a shell command", {
    command: v.pipe(v.string(), length(1, 2000), v.check(value => !/(?![\n\t])[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)), v.description("1 to 2000 characters without controls except tabs and newlines")),
    cwd: v.pipe(v.string(), length(1, 300), v.regex(/^[^\p{Cc}\p{Cf}\p{Cs}]+$/u), v.description("1 to 300 characters without control or format characters")),
    agent: v.literal("claude-code"),
  }, a => ({
    summary: `Run "${Array.from(a.command).slice(0, 80).join("")}" in ${a.cwd}`,
    facts: [["Command", a.command], ["Folder", a.cwd]],
    consequence: "Claude Code will run this command on your computer once you approve.",
    risk: isRisky(a.command) ? "critical" : "high",
  }), false),
  "payments.send": define("Send a payment", { amountMinor, currency, recipient: email }, a => ({
    summary: `Send ${money(a.amountMinor)} to ${a.recipient}`,
    facts: [["Amount", money(a.amountMinor)], ["Recipient", a.recipient]],
    consequence: `${money(a.amountMinor)} will be sent to ${a.recipient}. Test only. No money moves.`, risk: "high",
  })),
  "payments.refund": define("Refund a charge", {
    amountMinor, currency,
    chargeId: v.pipe(v.string(), v.regex(/^ch_[A-Za-z0-9]{6,40}$/), v.description("ch_ followed by 6 to 40 letters or digits")),
  }, a => ({
    summary: `Refund ${money(a.amountMinor)} on ${a.chargeId}`,
    facts: [["Charge", a.chargeId], ["Refund amount", money(a.amountMinor)]],
    consequence: `The customer would receive ${money(a.amountMinor)} back on their original payment method. Test only.`, risk: "medium",
  })),
  "email.send": define("Send an email", {
    to: email,
    // Exclude newlines and bidi overrides so the approver sees exactly what is approved.
    subject: v.pipe(v.string(), length(1, 120), v.regex(/^[^\p{Cc}\p{Cf}\uD800-\uDFFF]*$/u), v.description("1 to 120 characters without control or format characters")),
    recipientsCount: integer(100_000),
  }, a => ({
    summary: `Email '${a.subject}' to ${count(a.recipientsCount)} ${a.recipientsCount === 1 ? "recipient" : "recipients"}`,
    facts: [["To", a.to], ["Subject", a.subject], ["Recipients", count(a.recipientsCount)]],
    consequence: "The message would be delivered to the listed audience. Test only. No email is sent.",
    risk: a.recipientsCount > 1 ? "high" : "medium",
  })),
  "data.delete": define("Delete data", {
    resource: v.picklist(["customers", "orders", "invoices", "files"]), count: integer(10_000_000), environment: v.picklist(["staging", "production"]),
  }, a => ({
    summary: `Delete ${count(a.count)} ${a.resource} in ${a.environment}`,
    facts: [["Resource", a.resource], ["Records", count(a.count)], ["Environment", a.environment]],
    consequence: "This deletion cannot be undone. Test only. No records are deleted.", risk: a.environment === "production" ? "critical" : "high",
  })),
  "deploy.production": define("Deploy to production", {
    service: v.pipe(v.string(), v.regex(/^[a-z0-9-]{1,40}$/), v.description("1 to 40 lowercase letters, digits or hyphens")),
    version: v.pipe(v.string(), v.regex(/^[A-Za-z0-9._-]{1,40}$/), v.description("1 to 40 letters, digits, dots, underscores or hyphens")),
  }, a => ({
    summary: `Deploy ${a.service} ${a.version} to production`,
    facts: [["Service", a.service], ["Version", a.version], ["Environment", "production"]],
    consequence: "Live traffic would use the new version. Test only. No deployment runs.", risk: "high",
  })),
  "access.grant": define("Grant access", { user: email, role: v.picklist(["viewer", "editor", "admin"]) }, a => ({
    summary: `Grant ${a.role} access to ${a.user}`, facts: [["User", a.user], ["Role", a.role]],
    consequence: `${a.user} would gain ${a.role} permissions. Test only. Access stays unchanged.`, risk: a.role === "admin" ? "critical" : "medium",
  })),
};

export const actionNames = Object.keys(catalog) as (keyof typeof catalog)[];
export function validateAction(tool: unknown, args: unknown) {
  return typeof tool === "string" && Object.hasOwn(catalog, tool)
    ? catalog[tool as keyof typeof catalog](args)
    : { view: null, detail: "unknown action" };
}

export function describeAction(tool: unknown, args: unknown) {
  return validateAction(tool, args).view;
}

export function autoApprovable(tool: string, args: unknown) {
  const view = describeAction(tool, args);
  if (!view || view.risk === "critical") return false;
  return tool === "payments.send" || tool === "payments.refund" ||
    (tool === "email.send" && (args as { recipientsCount: number }).recipientsCount === 1);
}

export const maxPayment = 10_000;
const paymentActions = new Map([["payments.send", "Payments"], ["payments.refund", "Refunds"]]);

export function needsLiveCheck(tool: string, args: unknown, risk: Presentation["risk"], requested: boolean) {
  return requested || risk === "critical" ||
    (paymentActions.has(tool) && (args as { amountMinor: number }).amountMinor >= maxPayment);
}

// Classify the guide's examples through the same catalog and decision as proposals.
export function policyGuide() {
  function example(label: string, tool: keyof typeof catalog, args: object, requested = false) {
    const view = describeAction(tool, args);
    if (!view) throw new Error("Invalid policy example: " + tool);
    return { label, live: needsLiveCheck(tool, args, view.risk, requested) };
  }
  const deletion = { resource: "orders", count: 1 };
  const shell = { cwd: "/tmp", agent: "claude-code" };
  const payment = { amountMinor: 1, currency: "EUR", recipient: "vendor@example.com" };
  const rows = [
    example("Deleting staging data", "data.delete", { ...deletion, environment: "staging" }),
    example("Deleting production data", "data.delete", { ...deletion, environment: "production" }),
    example("Deploys", "deploy.production", { service: "web", version: "v1" }),
    example("Granting admin access", "access.grant", { user: "user@example.com", role: "admin" }),
    example("Risky shell commands", "shell.command", { ...shell, command: "npm publish" }),
    example("Other shell commands", "shell.command", { ...shell, command: "pwd" }),
    example(`Payments over your limits (under €${maxPayment / 100})`, "payments.send", payment),
  ];
  const requested = example("Any request where the agent asks for a live check", "payments.send", payment, true);
  return { maxPayment, paymentLabels: [...paymentActions.values()], rows, requested };
}
