import { t } from "../language.ts";
import { useEffect, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { editTime, formatTime, nextBreak } from "../break-times";
import type { TimeGroup } from "../break-times";
import { defaultBreakSchedule, type BreakSchedule } from "@coding-lights/shared";
import "./break-times.css";

function reminderGroups() {
  return [
    { key: "eyeMinutes", toggle: "eyeEnabled", title: t("眼保健操", "Eye exercises"), length: "08:02" },
    { key: "danceMinutes", toggle: "danceEnabled", title: t("运动提醒", "Movement"), length: "01:00" },
  ] as const;
}

export function BreakTimes({
  onPreview,
  hasBirdMedia = false,
}: {
  onPreview?: (dance: boolean) => void;
  hasBirdMedia?: boolean;
} = {}) {
  const [plan, setPlan] = useState<BreakSchedule | null>(() => isTauri() ? null : defaultBreakSchedule());
  const [open, setOpen] = useState(false);
  const [edit, setEdit] = useState<{ key: TimeGroup; before: number | null; text: string } | null>(null);
  const [error, setError] = useState("");
  const [loadFailed, setLoadFailed] = useState(false);
  const [readAttempt, setReadAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    if (!isTauri()) return;
    let live = true;
    let receivedUpdate = false;
    const events = listen<BreakSchedule>("break-schedule-changed", event => {
      receivedUpdate = true;
      if (live) setPlan(event.payload);
    });
    void events.then(() => invoke<BreakSchedule | null>("break_schedule"))
      .then(value => { if (live && !receivedUpdate) setPlan(value); })
      .catch(() => { if (live && !receivedUpdate) setLoadFailed(true); });
    return () => { live = false; void events.then(stop => stop()).catch(() => {}); };
  }, [readAttempt]);

  useEffect(() => {
    let timer = 0;
    const refresh = () => {
      clearTimeout(timer);
      if (document.hidden) return;
      setNow(new Date());
      timer = window.setTimeout(refresh, 60_000 - Date.now() % 60_000);
    };
    refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => { clearTimeout(timer); document.removeEventListener("visibilitychange", refresh); };
  }, []);

  if (!plan) return loadFailed ? <button className="rest-entry" type="button"
    onClick={() => { setLoadFailed(false); setReadAttempt(n => n + 1); }}>
    <span>{t("未能读取休息时间", "Can’t load schedule")}</span><span>{t("重试", "Retry")}</span>
  </button> : null;
  const summary = nextBreak(plan, now);
  if (!open) return <button className="rest-entry" type="button" onClick={() => {setNow(new Date()); setOpen(true);}}>
    <span><svg width="15" height="15" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <circle cx="9" cy="9" r="7"/><path d="M9 4v5l3 2" strokeLinecap="round"/>
    </svg>{t("休息", "Breaks")}</span>
    <span>{summary} <b>›</b></span>
  </button>;

  const save = async (schedule: BreakSchedule) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (isTauri()) await invoke("save_break_schedule", { schedule, previous: plan });
      setPlan(current => current === plan ? schedule : current);
      setEdit(null);
    } catch {
      setError(t("未能保存，请确认本机设置可用后重试", "Can’t save. Check local settings."));
      setReadAttempt(n => n + 1);
    } finally { setBusy(false); }
  };
  const commitEdit = (value: string | null) => {
    if (!edit) return;
    try { void save(editTime(plan, edit.key, edit.before, value)); }
    catch (err) { setError((err as Error).message); }
  };
  const preview = async (dance: boolean) => {
    setError("");
    if (onPreview) { onPreview(dance); return; }
    if (!isTauri()) { setError(t("请在桌面应用中试播", "Preview in the desktop app")); return; }
    try { await invoke("preview_break", { dance }); }
    catch (reason) { setError(reason === "空格已经在桌面上了" ? t(reason, "The bird is already on your desktop") : t("暂时无法预览提醒", "Preview unavailable")); }
  };
  const back = () => {setEdit(null); setError(""); setOpen(false);};
  return <section className="rest-times" aria-label={t("休息时间", "Breaks")} onKeyDown={e => {
    if (e.key === "Escape") {e.stopPropagation(); if (edit) {setEdit(null); setError("");} else back();}
  }}>
    <header className="dashboard-header rest-heading">
      <div className="toolbar">
        <button autoFocus className="toolbar-pill" type="button" aria-label={t("回到项目", "Back to projects")} title={t("回到项目", "Back to projects")} onClick={back}>
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m9.5 3-5 5 5 5"/></svg>
        </button>
        <h1>{t("休息时间", "Breaks")}</h1>
      </div>
      <small>{t("每天", "Daily")}</small>
    </header>
    <div className="rest-groups">
      {reminderGroups().map(group => <section key={group.key} aria-label={group.title} className="project-card agent-card">
        <div className="rest-kind">
          <button type="button" className="toolbar-pill rest-preview" aria-label={t("试一下", "Preview ") + group.title} title={t("预览提醒", "Preview reminder")}
            onClick={() => void preview(group.key === "danceMinutes")}>
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
              <path fill="currentColor" d="M3 1.4a.7.7 0 0 1 1-.6l7 4.6a.7.7 0 0 1 0 1.2l-7 4.6a.7.7 0 0 1-1-.6Z"/>
            </svg>
          </button>
          <strong>{!__CODING_LIGHTS_MEDIA__ && !hasBirdMedia && group.key === "eyeMinutes" ? t("护眼提醒", "Eye break") : group.title}</strong>
          {(__CODING_LIGHTS_MEDIA__ || hasBirdMedia) && <small className="project-time" title={t("视频时长", "Duration")}>{group.length}</small>}
          <button className="rest-switch" type="button" role="switch" aria-checked={plan[group.toggle]}
            disabled={busy} aria-label={group.key === "eyeMinutes" ? t("眼保健操提醒", "Eye break reminders") : group.title}
            onClick={() => void save({...plan, [group.toggle]:!plan[group.toggle]})}><i/></button>
        </div>
        <div className="agent-panel rest-slots">{[...plan[group.key], null].map(time => {
          const label = time === null ? "＋" : formatTime(time);
          const selected = edit?.key === group.key && time === edit.before;
          return <button key={label} className="rest-slot" type="button" disabled={busy} aria-pressed={selected}
            aria-label={(time === null ? t("添加", "Add ") : t("修改", "Edit ")) + group.title + t("时间 ", " time ") + label}
            onClick={() => {setError(""); setEdit({key: group.key, before: time, text: time === null ? "" : label});}}>
            {label}</button>;
        })}</div>
      </section>)}
      {!error && <p className="rest-tip">{t("点 ▶ 唤出空格。21:00 起，有任务才提醒做眼操。", "▶ Preview. After 21:00, eye breaks only run during tasks.")}</p>}
    </div>
    {error && <small role="alert">{error}</small>}
    {edit ? <form key={edit.key + edit.before} onSubmit={e => {
      e.preventDefault();
      commitEdit(edit.text);
    }}>
      <input autoFocus aria-label={t("提醒时间", "Time")} type="text" maxLength={5} placeholder="15:30"
        onFocus={e => e.target.select()} value={edit.text}
        onChange={e => {setEdit({...edit, text:e.target.value}); setError("");}}/>
      <button type="submit" disabled={busy}>{t("确定", "Save")}</button>
      {edit.before !== null && plan[edit.key].length > 1 &&
        <button type="button" disabled={busy} onClick={() => commitEdit(null)}>{t("删除", "Delete")}</button>}
      <button type="button" disabled={busy} onClick={() => {setEdit(null); setError("");}}>{t("取消", "Cancel")}</button>
    </form> : <footer>{busy ? t("正在保存…", "Saving…") : summary}<small>{t("点时间修改", "Tap to edit")}</small></footer>}
  </section>;
}
