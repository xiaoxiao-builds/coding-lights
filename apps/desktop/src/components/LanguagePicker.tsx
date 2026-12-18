import { useState } from "react";
import { changeLanguage } from "../language-settings";
import { languageSnapshot, t, type Preference } from "../language";

export function LanguagePicker() {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const label = t("语言", "Language");
  const choose = async (value: Preference) => {
    setBusy(true);
    setFailed(false);
    try { await changeLanguage(value); }
    catch { setFailed(true); }
    finally { setBusy(false); }
  };
  return (
    <label className="toolbar-pill language-picker" title={label}>
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="10" />
        <ellipse cx="12" cy="12" rx="4" ry="10" />
        <path d="M2 12h20" />
      </svg>
      <select aria-label={label} value={languageSnapshot().preference} disabled={busy}
        onChange={event => void choose(event.target.value as Preference)}>
        <option value="system">{t("跟随系统", "System default")}</option>
        <option value="zh" lang="zh-CN">简体中文</option>
        <option value="en" lang="en">English</option>
      </select>
      {failed && <small role="alert">{t("语言未保存，请重试", "Couldn’t save language. Try again.")}</small>}
    </label>
  );
}
