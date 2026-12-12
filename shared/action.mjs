const loneSurrogate = /[\uD800-\uDFFF]/u;

function stringJSON(value) {
  if (loneSurrogate.test(value)) throw new TypeError("Invalid Unicode in action");
  return JSON.stringify(value);
}

function isRecord(value) {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

function memberJSON(object, key, ancestors) {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
    throw new TypeError("Action members must be JSON data properties");
  }
  return valueJSON(descriptor.value, ancestors);
}

function valueJSON(value, ancestors) {
  if (typeof value === "string") return stringJSON(value);
  if (value === null || typeof value === "boolean" || Number.isFinite(value)) {
    return JSON.stringify(value);
  }
  const array = Array.isArray(value);
  if (!array && !isRecord(value)) throw new TypeError("Action requires JSON values");
  if (ancestors.has(value)) throw new TypeError("Action cannot contain cycles");
  ancestors.add(value);

  const keys = Reflect.ownKeys(value);
  let serialized;
  if (array) {
    if (keys.length !== value.length + 1) {
      throw new TypeError("Action arrays must be dense and have no extra properties");
    }
    const items = Array.from({ length: value.length }, (_, index) => memberJSON(value, index, ancestors));
    serialized = `[${items.join(",")}]`;
  } else {
    if (keys.some(key => typeof key !== "string")) {
      throw new TypeError("Action object keys must be strings");
    }
    const entries = keys.sort().map(key => `${stringJSON(key)}:${memberJSON(value, key, ancestors)}`);
    serialized = `{${entries.join(",")}}`;
  }

  ancestors.delete(value);
  return serialized;
}

export function canonicalJSON(value) {
  return valueJSON(value, new WeakSet());
}

/** Hash a tool name and scoped JSON arguments using RFC 8785 serialization. */
export async function actionHash(tool, args) {
  if (typeof tool !== "string" || tool.trim() === "" || !isRecord(args)) {
    throw new TypeError("Expected a tool name and JSON arguments object");
  }
  const canonical = canonicalJSON({ tool, args });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}
