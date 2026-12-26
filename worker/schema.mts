import * as v from "valibot";
import type { StandardSchemaWithJSON } from "@modelcontextprotocol/server";

// Valibot schemas that decide, and word their problems, as the Zod 4.6.7 schemas they replaced
// did (AGT-391). Valibot's own strictObject and record skip `constructor`, `prototype` and
// `__proto__` and test `key in entries`, so a key Zod refused would pass; these read keys as Zod
// does. test/zod-parity.test.mjs holds the old Zod schemas and proves the same answers.

/** Zod 4.6.7's name for a value's type in "received …" (`util.parsedType`, locale `getTypeName`). */
export function zodType(input: unknown): string {
  if (typeof input === "number") return Number.isNaN(input) ? "NaN" : Number.isFinite(input) ? "number" : String(input);
  if (typeof input === "object") {
    if (input === null) return "null";
    if (Array.isArray(input)) return "array";
    if (Object.getPrototypeOf(input) !== Object.prototype && "constructor" in input && input.constructor) {
      return (input.constructor as { name: string }).name;
    }
    return "object";
  }
  return typeof input;
}

/** Zod's `util.isObject`: an object that is not null and not an array. */
export const isObject = (input: unknown): input is Record<string, unknown> =>
  typeof input === "object" && input !== null && !Array.isArray(input);

/** Zod's `util.isPlainObject`, which its record asks for. */
function isPlainObject(input: unknown): input is Record<string, unknown> {
  if (!isObject(input)) return false;
  const ctor = (input as { constructor?: unknown }).constructor;
  if (ctor === undefined || typeof ctor !== "function") return true;
  const proto = (ctor as { prototype?: unknown }).prototype;
  if (!isObject(proto)) return false;
  return Object.prototype.hasOwnProperty.call(proto, "isPrototypeOf");
}

/** A text's length in code points, as Zod 4.6.7's `.min()` and `.max()` count it: a lone surrogate counts one. */
export function codePointLength(text: string): number {
  let count = text.length;
  for (let i = 0; i < text.length - 1; i++) {
    if ((text.charCodeAt(i) & 0xfc00) === 0xd800 && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      count--;
      i++;
    }
  }
  return count;
}

const expected = (type: string, input: unknown) => `Invalid input: expected ${type}, received ${zodType(input)}`;

type PathItem = v.ObjectPathItem;
const at = (input: Record<string, unknown>, key: string): PathItem =>
  ({ type: "object", origin: "value", input, key, value: input[key] });

/**
 * `z.string()`, or `z.string().max(max)`. Zod measures the length of any value that has one, even
 * after the type check failed: an array of 3,000 items under `.max(2048)` also gets "Too big:
 * expected array to have <=2048 items".
 */
export function zodString(max?: number) {
  return v.pipe(
    v.unknown(),
    v.rawCheck(({ dataset, addIssue }) => {
      const input = dataset.value;
      if (typeof input !== "string") addIssue({ message: expected("string", input) });
      if (max === undefined || input === null || input === undefined) return;
      const raw = (input as { length?: unknown }).length;
      if (raw === undefined) return;
      const length = typeof input === "string" ? codePointLength(input) : raw as number;
      if (length <= max) return;
      const origin = Array.isArray(input) ? "array" : typeof input === "string" ? "string" : "unknown";
      const unit = origin === "array" ? "items" : origin === "string" ? "characters" : null;
      addIssue({ message: unit ? `Too big: expected ${origin} to have <=${max} ${unit}` : `Too big: expected ${origin} to be <=${max}` });
    }),
    v.transform(input => input as string),
  );
}

/** `z.number()`: NaN and ±Infinity are refused as a wrong type. */
export const zodNumber = () => v.pipe(
  v.unknown(),
  v.check((input): input is number => typeof input === "number" && Number.isFinite(input), issue => expected("number", issue.input)),
  v.transform(input => input as number),
);

/** `z.boolean()`. */
export const zodBoolean = () => v.boolean(issue => expected("boolean", issue.input));

/** `z.record(z.string(), z.unknown())`: a plain object; every own enumerable key but `__proto__` is kept. */
export const zodRecord = () => v.pipe(
  v.unknown(),
  v.rawTransform(({ dataset, addIssue, NEVER }) => {
    const input = dataset.value;
    if (!isPlainObject(input)) {
      addIssue({ message: expected("record", input) });
      return NEVER;
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(input)) if (key !== "__proto__") out[key] = input[key];
    return out;
  }),
);

type Entries = Record<string, v.GenericSchema>;
type Optional = v.OptionalSchema<v.GenericSchema, undefined>;
type Output<E extends Entries> =
  { [K in keyof E as E[K] extends Optional ? never : K]: v.InferOutput<E[K]> } &
  { [K in keyof E as E[K] extends Optional ? K : never]?: v.InferOutput<E[K]> };

/**
 * `z.strictObject(entries)` in Zod 4.6.7's order. Each declared key in turn, a missing one read as
 * undefined (an optional key may be left out); then one problem at the object naming every key it
 * does not know, `Unrecognized key: "a"` or `Unrecognized keys: "a", "b"`, an own `__proto__`
 * included. The output holds the declared keys in their order.
 */
export function zodStrictObject<const E extends Entries>(entries: E) {
  const keys = Object.keys(entries);
  return v.pipe(
    v.unknown(),
    v.rawTransform(({ dataset, addIssue, NEVER }) => {
      const input = dataset.value;
      if (!isObject(input)) {
        addIssue({ message: expected("object", input) });
        return NEVER;
      }
      const out: Record<string, unknown> = {};
      let failed = false;
      for (const key of keys) {
        const schema = entries[key];
        if (!(key in input) && schema.type === "optional") continue;
        const result = v.safeParse(schema, input[key]);
        if (result.success) {
          out[key] = result.output;
        } else {
          failed = true;
          for (const issue of result.issues) {
            addIssue({ message: issue.message, path: [at(input, key), ...(issue.path ?? [])] as [PathItem, ...PathItem[]] });
          }
        }
      }
      const unknown: string[] = [];
      for (const key in input) if (!Object.prototype.hasOwnProperty.call(entries, key)) unknown.push(key);
      if (unknown.length) {
        addIssue({ message: `Unrecognized key${unknown.length > 1 ? "s" : ""}: ${unknown.map(key => `"${key}"`).join(", ")}` });
        failed = true;
      }
      return failed ? NEVER : out as Output<E>;
    }),
  );
}

/** One argument of an MCP tool: its schema and the JSON Schema the tool lists for it. */
interface Field {
  schema: v.GenericSchema;
  json: Record<string, unknown>;
}

/**
 * An MCP tool's input: `zodStrictObject` of the fields, listed with the JSON Schema Zod 4.6.7 gave
 * for the same object (`additionalProperties: false`, the required keys in order). The SDK reads it
 * through Standard Schema's `jsonSchema`, which Valibot does not provide itself.
 */
export function mcpInput<const F extends Record<string, Field>>(fields: F) {
  const entries = Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field.schema])) as { [K in keyof F]: F[K]["schema"] };
  const schema = zodStrictObject(entries);
  const required = Object.keys(fields).filter(key => fields[key].schema.type !== "optional");
  const json = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field.json])),
    ...(required.length ? { required } : {}),
    additionalProperties: false,
  };
  const standard = schema["~standard"];
  type Out = v.InferOutput<typeof schema>;
  const tool: StandardSchemaWithJSON<unknown, Out> = {
    "~standard": {
      version: 1,
      vendor: standard.vendor,
      validate: standard.validate as StandardSchemaWithJSON<unknown, Out>["~standard"]["validate"],
      jsonSchema: { input: () => structuredClone(json), output: () => structuredClone(json) },
    },
  };
  return tool;
}
