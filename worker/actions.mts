import { isRisky } from "../integrations/claude-code/patterns.mjs";
import { z } from "zod";

const email = z.string().max(254).regex(/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/).describe("an email address");
const integer = (max: number) => z.number().int().min(1).max(max).describe(`an integer from 1 to ${max}`);
const amountMinor = integer(1_000_000);
const currency = z.literal("EUR");
const money = (minor: number) => "€" + (minor / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const count = (n: number) => n.toLocaleString("en-US");

interface Presentation {
  summary: string;
  facts: [string, string][];
  consequence: string;
  risk: "medium" | "high" | "critical";
}

function define<T extends z.ZodObject>(title: string, schema: T, describe: (args: z.infer<T>) => Presentation, simulated = true) {
  return (args: unknown) => {
    const result = schema.safeParse(args);
    if (!result.success) {
      const issue = result.error.issues[0];
      // Only use catalog field names and constraints. Unknown keys can contain private input.
      const field = issue.path[0];
      if (typeof field !== "string" || !Object.hasOwn(schema.shape, field)) {
        return { view: null, detail: issue.code === "unrecognized_keys" ? "unexpected action arguments" : "args must be an object" };
      }
      const constraint = issue.code === "invalid_value" ? issue.values.join(" or ") : schema.shape[field].description;
      return { view: null, detail: `${field} must be ${constraint}` };
    }
    const view = describe(result.data);
    const summary = view.summary + (simulated ? " (test only)" : "");
    return { view: { ...view, title, summary } };
  };
}

const catalog = {
  "shell.command": define("Run a shell command", z.strictObject({
    command: z.string().min(1).max(2000).refine(value => !/(?![\n\t])[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)).describe("1 to 2000 characters without controls except tabs and newlines"),
    cwd: z.string().min(1).max(300).regex(/^[^\p{Cc}\p{Cf}\p{Cs}]+$/u).describe("1 to 300 characters without control or format characters"),
    agent: z.literal("claude-code"),
  }), a => ({
    summary: `Run "${Array.from(a.command).slice(0, 80).join("")}" in ${a.cwd}`,
    facts: [["Command", a.command], ["Folder", a.cwd]],
    consequence: "Claude Code will run this command on your computer once you approve.",
    risk: isRisky(a.command) ? "critical" : "high",
  }), false),
  "payments.send": define("Send a payment", z.strictObject({ amountMinor, currency, recipient: email }), a => ({
    summary: `Send ${money(a.amountMinor)} to ${a.recipient}`,
    facts: [["Amount", money(a.amountMinor)], ["Recipient", a.recipient]],
    consequence: `${money(a.amountMinor)} will be sent to ${a.recipient}. Test only — no money moves.`, risk: "high",
  })),
  "payments.refund": define("Refund a charge", z.strictObject({
    amountMinor, currency,
    chargeId: z.string().regex(/^ch_[A-Za-z0-9]{6,40}$/).describe("ch_ followed by 6 to 40 letters or digits"),
  }), a => ({
    summary: `Refund ${money(a.amountMinor)} on ${a.chargeId}`,
    facts: [["Charge", a.chargeId], ["Refund amount", money(a.amountMinor)]],
    consequence: `The customer would receive ${money(a.amountMinor)} back on their original payment method. Test only.`, risk: "medium",
  })),
  "email.send": define("Send an email", z.strictObject({
    to: email,
    // Exclude newlines and bidi overrides so the approver sees exactly what is approved.
    subject: z.string().min(1).max(120).regex(/^[^\p{Cc}\p{Cf}\uD800-\uDFFF]*$/u).describe("1 to 120 characters without control or format characters"),
    recipientsCount: integer(100_000),
  }), a => ({
    summary: `Email '${a.subject}' to ${count(a.recipientsCount)} ${a.recipientsCount === 1 ? "recipient" : "recipients"}`,
    facts: [["To", a.to], ["Subject", a.subject], ["Recipients", count(a.recipientsCount)]],
    consequence: "The message would be delivered to the listed audience. Test only — no email is sent.",
    risk: a.recipientsCount > 1 ? "high" : "medium",
  })),
  "data.delete": define("Delete data", z.strictObject({
    resource: z.enum(["customers", "orders", "invoices", "files"]), count: integer(10_000_000), environment: z.enum(["staging", "production"]),
  }), a => ({
    summary: `Delete ${count(a.count)} ${a.resource} in ${a.environment}`,
    facts: [["Resource", a.resource], ["Records", count(a.count)], ["Environment", a.environment]],
    consequence: "This deletion cannot be undone. Test only — no records are deleted.", risk: a.environment === "production" ? "critical" : "high",
  })),
  "deploy.production": define("Deploy to production", z.strictObject({
    service: z.string().regex(/^[a-z0-9-]{1,40}$/).describe("1 to 40 lowercase letters, digits or hyphens"),
    version: z.string().regex(/^[A-Za-z0-9._-]{1,40}$/).describe("1 to 40 letters, digits, dots, underscores or hyphens"),
  }), a => ({
    summary: `Deploy ${a.service} ${a.version} to production`,
    facts: [["Service", a.service], ["Version", a.version], ["Environment", "production"]],
    consequence: "Live traffic would use the new version. Test only — no deployment runs.", risk: "high",
  })),
  "access.grant": define("Grant access", z.strictObject({ user: email, role: z.enum(["viewer", "editor", "admin"]) }), a => ({
    summary: `Grant ${a.role} access to ${a.user}`, facts: [["User", a.user], ["Role", a.role]],
    consequence: `${a.user} would gain ${a.role} permissions. Test only — access stays unchanged.`, risk: a.role === "admin" ? "critical" : "medium",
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
