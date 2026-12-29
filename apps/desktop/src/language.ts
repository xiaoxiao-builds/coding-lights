export type Language = "zh" | "en";
export type Preference = "system" | Language;

export function resolveLanguage(preference: Preference, systemLocale: string): Language {
  if (preference !== "system") return preference;
  return /^zh(?:[-_]|$)/i.test(systemLocale) ? "zh" : "en";
}

// One snapshot per webview. The language is applied before React's first render.
let current = { preference: "system" as Preference, language: "zh" as Language };
const listeners = new Set<() => void>();

export function languageSnapshot() {
  return current;
}

export function subscribeLanguage(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function applyLanguage(preference: Preference, systemLocale: string) {
  const language = resolveLanguage(preference, systemLocale);
  if (typeof document !== "undefined") document.documentElement.lang = language === "zh" ? "zh-CN" : "en";
  if (language === current.language && preference === current.preference) return;
  current = { preference, language };
  for (const listener of listeners) listener();
}

export function t(zh: string, en: string): string {
  return current.language === "zh" ? zh : en;
}
