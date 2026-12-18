// Sources report only availability. Observations and private error details stay local.
export function sourceHealth(source, status, onHealth) {
  const health = { source, status };
  try { onHealth?.(health); } catch { /* Diagnostics cannot interrupt monitoring. */ }
  return health;
}

// The lane supplies one fact-specific capability, or null when it is unplugged.
export async function runEnhancer(source, observe, onHealth) {
  if (!observe) return { health: sourceHealth(source, "disabled", onHealth) };
  try {
    return { value: await observe(), health: sourceHealth(source, "available", onHealth) };
  } catch {
    return { health: sourceHealth(source, "unavailable", onHealth) };
  }
}

// SQLite transactions are synchronous. Their read capabilities must expire before the callback returns.
export function observeEnhancer(source, observe, onHealth) {
  if (!observe) return { health: sourceHealth(source, "disabled", onHealth) };
  try {
    return { value: observe(), health: sourceHealth(source, "available", onHealth) };
  } catch {
    return { health: sourceHealth(source, "unavailable", onHealth) };
  }
}
