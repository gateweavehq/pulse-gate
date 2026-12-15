const key = "turnsOnly";
let fallback = false;

export function getTurnsOnly() {
  try {
    return localStorage.getItem(key) === "true";
  } catch {
    return fallback;
  }
}

export function setTurnsOnly(value: boolean) {
  fallback = value;
  try {
    localStorage.setItem(key, String(value));
  } catch {
    // The current check can still use the choice.
  }
}
