// Run the same status rules as the app, entirely in memory.
import {aggregateColors, statusDisplayText, statusToColor} from "../packages/shared/src/status.ts";

const tasks = {Docs: "running", API: "running", Web: "running"};
const lights = {green: "⚪ ⚪ 🟢", yellow: "⚪ 🟡 ⚪", red: "🔴 ⚪ ⚪"};

function show(message) {
  const color = aggregateColors(Object.values(tasks).map(statusToColor));
  const attention = Object.entries(tasks)
    .filter(([, status]) => statusToColor(status) !== "green")
    .map(([project, status]) => project + " · " + statusDisplayText(status));
  console.log(lights[color], color.padEnd(6), [message, ...attention].join("  |  "));
}

console.log("Coding Lights  ·  Overall signal / 总灯色  ·  Simulation / 虚构任务");
show("Three tasks running");
tasks.API = "waiting_input";
show("API needs your answer");
tasks.Web = "test_failed";
show("Web tests failed");
tasks.Web = "running";
show("Web restarted, API still waiting");
tasks.API = "running";
show("Answer sent, all running");
