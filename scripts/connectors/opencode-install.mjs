import {standaloneReporter} from "./sender.mjs";
import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {connectorPath} from "../../packages/daemon/dist/adapters/connector.js";
import {approveConnector, ownsFile} from "./approval.mjs";

export const preset = fileURLToPath(new URL("./opencode.json", import.meta.url));
const launcher = fileURLToPath(new URL("../../connect", import.meta.url));

function safeDirectory(dir, create) {
  if (create && !fs.existsSync(dir)) fs.mkdirSync(dir, {mode: 0o700});
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o022)) throw new Error();
}

// Only a bundled, reviewed plugin may be installed. No executable path comes from a manifest.
export function manageOpenCode(action, home, support, config, helper = launcher) {
  const enable = action === "enable";
  if (!enable && action !== "disable") throw new Error();
  if (enable) fs.accessSync(helper, fs.constants.X_OK);
  let dir = home;
  for (const part of [".config", "opencode", "plugins"]) {
    dir = path.join(dir, part);
    safeDirectory(dir, enable);
  }
  const plugin = path.join(dir, "coding-lights.js");
  const source = fs.readFileSync(new URL("./opencode.js", import.meta.url), "utf8")
    .replace('import {createReporter} from "./reporter.mjs";', standaloneReporter)
    .replace('"__CODING_LIGHTS_HELPER__"', () => JSON.stringify(helper));
  const data = JSON.stringify(config);
  const hasPlugin = ownsFile(plugin, source);
  if (enable) {
    if (hasPlugin) throw new Error("Slot occupied");
    const approval = approveConnector(support, config);
    try { fs.writeFileSync(plugin, source, {flag: "wx", mode: 0o600}); }
    catch (error) {
      if (ownsFile(approval, data)) fs.unlinkSync(approval);
      throw error;
    }
  } else {
    const approval = connectorPath(support, config.id);
    const hasApproval = ownsFile(approval, data);
    if (hasPlugin) fs.unlinkSync(plugin);
    if (hasApproval) fs.unlinkSync(approval);
  }
}
