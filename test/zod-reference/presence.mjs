// The schemas of worker/presence.mts as they were on main at 9247ecc: the Zod reference for
// test/zod-parity.test.mjs. Do not change them; they are what the Valibot schemas must match.
import { z } from "zod";
import { sideOf, timing } from "../../dist/src/presencePlan.js";

const REACTION_TOLERANCE_MS = 20;
const step = z.strictObject({
  action: z.enum(["close-eyes", "turn-left", "turn-right"]),
  side: z.enum(["left", "right"]).nullable(),
  cueDelayMs: z.number().int(),
  reactionMs: z.number().int(),
}).refine(({ action, side, cueDelayMs, reactionMs }) => {
  const { minDelay, maxDelay, minReaction, maxReaction } = timing(action);
  return side === sideOf(action) && cueDelayMs >= minDelay && cueDelayMs <= maxDelay &&
    reactionMs >= minReaction - REACTION_TOLERANCE_MS && reactionMs <= maxReaction + REACTION_TOLERANCE_MS;
});
const pass = z.strictObject({
  method: z.literal("smartspectra"), liveSignal: z.literal(true),
  challenge: z.tuple([step, step, step]), completedAt: z.number().int().positive(),
  attention: z.literal("ok"),
});
const storedPass = z.union([
  pass.extend({ plan: z.literal("turns").optional() }),
  z.strictObject({
    method: z.literal("smartspectra-server"), liveSignal: z.literal(true), attention: z.literal("ok"),
    completedAt: z.number().int(),
    challenge: z.union([
      z.tuple([z.strictObject({ action: z.enum(["turn-left", "turn-right"]) })]),
      z.array(z.strictObject({ action: step.shape.action })).length(3),
    ]),
  }),
]);
const result = z.discriminatedUnion("attention", [pass, pass.extend({
  attention: z.literal("low"), liveSignal: z.boolean(), challenge: z.array(step).max(3),
})]);
const submission = z.strictObject({ id: z.string(), nonce: z.uuid(), result });

export { submission, storedPass };
