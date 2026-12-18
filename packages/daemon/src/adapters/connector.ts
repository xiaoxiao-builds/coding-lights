import fs from "node:fs";
import path from "node:path";
import {
  isToolId, isGenericLifecycleStatus, listToolDescriptors, parseJsonWithoutDuplicateKeys, registerToolDescriptor, resolveToolDescriptor,
} from "@coding-lights/shared";
import { readPrivateTextFile } from "@coding-lights/shared/private-config";

export interface Connector {
  version: 1;
  id: string;
  name: string;
  events: Record<string, string>;
}

const record = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);

// Only a local display identity and a mapping of event names. Never a command, URL or script.
export function parseConnector(text: string): Connector {
  const value = parseJsonWithoutDuplicateKeys(text);
  if (!record(value) || Object.keys(value).length !== 4 || value.version !== 1 || !isToolId(value.id)
    || typeof value.name !== "string" || !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._+-]{0,31}$/u.test(value.name)
    || value.name !== value.name.trim() || !record(value.events)) throw new Error("Invalid connector");
  const events = Object.entries(value.events);
  if (events.length < 1 || events.length > 64 || !events.every(([name, status]) =>
    /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/u.test(name) && typeof status === "string" && isGenericLifecycleStatus(status))) {
    throw new Error("Invalid event mapping");
  }
  return {version: 1, id: value.id, name: value.name, events: value.events as Record<string, string>};
}

export function registerConnector({id, name}: Connector) {
  const labels = new Set([id, name.toLowerCase()]);
  if (resolveToolDescriptor(id) || resolveToolDescriptor(name) || listToolDescriptors().some(tool =>
    [tool.display_name, tool.short_label, tool.rail_label, tool.delegation_label].some(v => labels.has(v.toLowerCase())))) {
    throw new Error("Conflicting tool identity");
  }
  return registerToolDescriptor({id, display_name: name, short_label: name, aliases: [], capabilities: []});
}

function privateFolder(dir: string): boolean {
  const info = fs.lstatSync(dir, {throwIfNoEntry: false});
  return !!info?.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o7777) === 0o700;
}

export function connectorDirectory(support: string, create = false): string {
  if (!path.isAbsolute(support) || path.resolve(support) !== support || !privateFolder(support)) {
    throw new Error("Expected private app support folder");
  }
  const dir = path.join(support, "connectors");
  if (create && !fs.existsSync(dir)) fs.mkdirSync(dir, {mode: 0o700});
  if (!privateFolder(dir)) throw new Error("Expected private connector folder");
  return dir;
}

export const connectorLimit = 32;
export const connectorSuffix = ".coding-lights.json";

export function connectorPath(support: string, id: string): string {
  if (!isToolId(id)) throw new Error("Invalid connector ID");
  return path.join(connectorDirectory(support), id + connectorSuffix);
}

export function readConnector(support: string, id: string): Connector {
  const text = readPrivateTextFile(connectorPath(support, id));
  if (!text) throw new Error("Missing or unsafe connector");
  const config = parseConnector(text);
  if (config.id !== id) throw new Error("Mismatched connector ID");
  return config;
}

// Snapshot approvals at startup. A broken optional connector must not disable built-in monitoring.
export function loadLocalConnectors(support?: string): void {
  if (!support || process.platform !== "darwin") return;
  try {
    const dir = fs.opendirSync(connectorDirectory(support));
    const ids: string[] = [];
    try {
      for (let entry; (entry = dir.readSync());) {
        if (!entry.isFile() || !entry.name.endsWith(connectorSuffix)) continue;
        if (ids.length === connectorLimit) return;
        ids.push(entry.name.slice(0, -connectorSuffix.length));
      }
    } finally { dir.closeSync(); }
    for (const id of ids.sort()) {
      try { registerConnector(readConnector(support, id)); }
      catch { /* An invalid approval grants no identity. */ }
    }
  } catch { /* No private connector directory. */ }
}
