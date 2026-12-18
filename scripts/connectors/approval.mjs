import fs from "node:fs";
import {connectorDirectory, connectorLimit, connectorPath, connectorSuffix} from "../../packages/daemon/dist/adapters/connector.js";

export function approveConnector(support, config) {
  const dir = connectorDirectory(support, true);
  if (fs.readdirSync(dir).filter(name => name.endsWith(connectorSuffix)).length >= connectorLimit) throw new Error();
  const file = connectorPath(support, config.id);
  fs.writeFileSync(file, JSON.stringify(config), {flag: "wx", mode: 0o600});
  return file;
}

// A preset removes only the exact bytes it installed. A user can also withdraw
// a standalone approval after its mapping has become unreadable.
export function ownsFile(file, expected) {
  const info = fs.lstatSync(file, {throwIfNoEntry: false});
  if (!info) return false;
  if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid()
    || (expected !== undefined && (info.size !== Buffer.byteLength(expected)
      || fs.readFileSync(file, "utf8") !== expected))) throw new Error("File ownership mismatch");
  return true;
}
