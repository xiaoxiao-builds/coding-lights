// A Stop hook can arrive after the user reads the reply. Allow that skew only
// when the host marker has advanced since a known, confirmed turn.
export function createReadMarkers(hookLagMs) {
  const confirmed = new Map();
  return {
    clear: () => confirmed.clear(),
    remember(key, time) {
      if (!Number.isSafeInteger(time) || time > Date.now() + 5000 || time <= (confirmed.get(key) ?? -Infinity)) return;
      confirmed.delete(key);
      confirmed.set(key, time);
      if (confirmed.size > 128) confirmed.delete(confirmed.keys().next().value);
    },
    isCurrent(key, replyAt, readAt, turnAt = readAt) {
      if (!Number.isFinite(replyAt) || !Number.isSafeInteger(readAt) || readAt > Date.now() + 5000) return false;
      const previous = confirmed.get(key);
      if (previous !== undefined && readAt <= previous) return false;
      const advanced = previous !== undefined && Number.isSafeInteger(turnAt) && turnAt > previous;
      return readAt >= replyAt - (advanced ? hookLagMs : 0);
    },
  };
}
