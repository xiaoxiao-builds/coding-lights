import { t } from "./language.ts";

export type BreakSchedule = ReturnType<typeof defaultBreakSchedule>;

export function defaultBreakSchedule() {
  return {
    eyeEnabled: false, eyeMinutes: [630, 690, 870, 930, 990, 1050, 1110, 1260, 1320],
    danceEnabled: false, danceMinutes: [1200],
  };
}

export type TimeGroup = "eyeMinutes" | "danceMinutes";

export function formatTime(minute: number) {
  return [Math.floor(minute / 60), minute % 60].map(value => String(value).padStart(2, "0")).join(":");
}

export function nextBreak(plan: BreakSchedule, now: Date) {
  const minute = now.getHours() * 60 + now.getMinutes();
  const events = [
    ...(plan.eyeEnabled ? plan.eyeMinutes.map(time => ({ time, name: t("眼操", "Eye break") })) : []),
    ...(plan.danceEnabled ? plan.danceMinutes.map(time => ({ time, name: t("运动提醒", "Movement") })) : []),
  ].sort((a, b) => a.time - b.time);
  const next = events.find(event => event.time > minute) ?? events[0];
  return next ? (next.time <= minute ? t("明天 ", "Tomorrow ") : t("下次 ", "Next ")) + formatTime(next.time) + "  " + next.name : t("提醒已关闭", "Reminders off");
}

export function editTime(plan: BreakSchedule, group: TimeGroup, previous: number | null, value: string | null) {
  const times = plan[group].filter(m => m !== previous);
  if (value !== null) {
    const parsed = /^(\d{1,2}):?(\d{2})$/.exec(value.trim().replace("：", ":"));
    if (!parsed || +parsed[1] > 23 || +parsed[2] > 59) throw Error(t("请输入时间，如 15:30", "Enter a time like 15:30"));
    const next = +parsed[1] * 60 + +parsed[2];
    if (times.includes(next)) throw Error(t("这个时间已经设置过了", "Time already scheduled"));
    if (plan[group === "eyeMinutes" ? "danceMinutes" : "eyeMinutes"].includes(next)) {
      throw Error(group === "eyeMinutes" ? t("这时已有运动提醒，请错开时间", "A movement break is set for this time") : t("这时已有眼操，请错开时间", "An eye break is set for this time"));
    }
    times.push(next);
  }
  if (!times.length) throw Error(t("保留最后一个时间，可用开关暂停", "Keep one time. Use the switch to pause."));
  return { ...plan, [group]: times.sort((a, b) => a - b) };
}
