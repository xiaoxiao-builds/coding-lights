import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { applyLanguage, languageSnapshot, type Preference } from "./language.ts";

function systemLocale() {
  return navigator.languages?.[0] || navigator.language || "en";
}

type NativeLanguage = { preference: Preference; chinese: boolean };

function applyNative({ preference, chinese }: NativeLanguage) {
  applyLanguage(preference, chinese ? "zh" : "en");
}

// Ignore an older read that finishes after a change from another window.
let revision = 0;
async function syncLanguage(preference?: Preference) {
  if (!isTauri()) {
    applyLanguage(preference ?? languageSnapshot().preference, systemLocale());
    return;
  }
  const request = ++revision;
  const value = await invoke<NativeLanguage>("ui_language", { preference: preference ?? null });
  if (request === revision) applyNative(value);
}

export function changeLanguage(preference: Preference) {
  return syncLanguage(preference);
}

export async function initializeLanguage() {
  const refresh = () => syncLanguage().catch(() => {});
  window.addEventListener("languagechange", refresh);
  if (isTauri()) {
    // Subscribe before reading so an opening break window cannot miss a switch.
    await listen<NativeLanguage>("ui-language-changed", ({ payload }) => {
      revision++;
      applyNative(payload);
    }).catch(() => {});
    window.addEventListener("focus", refresh);
  }
  await syncLanguage().catch(() => applyLanguage(languageSnapshot().preference, systemLocale()));
}
