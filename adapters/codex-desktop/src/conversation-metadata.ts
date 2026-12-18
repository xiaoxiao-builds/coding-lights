import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withStableReadonlySqliteSnapshot } from "@coding-lights/platform/sqlite-snapshot";

export interface CodexConversationPresentation {
  id: string;
  title?: string;
  parent_id?: string;
  parent_title?: string;
  relation?: "branch";
}
export interface ConversationIdentityBinding { identityKey: string; hostKey: string }
interface Statement { get(...parameters: string[]): unknown; all(): unknown[] }
interface MetadataDatabase { prepare(sql: string): Statement }
export interface CodexConversationReadOptions {
  enabled?: boolean;
  readBinding?: () => ConversationIdentityBinding | null;
  /** Isolated fixtures can supply a path and snapshot reader, never runtime configuration. */
  databasePath?: string;
  inspectSnapshot?: (databasePath: string, inspect: (database: MetadataDatabase) => Map<string, CodexConversationPresentation | null>) => Map<string, CodexConversationPresentation | null>;
}
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const LOCAL_HOST = `local:${createHash("sha256").update(JSON.stringify(["local", "local", null])).digest("hex")}`;
const MAX_CURRENT = 32;
const MAX_FAMILY_BYTES = 512 * 1024 * 1024;
const REQUIRED = ["id", "name", "creator_account_id", "creator_user_id"];
const safeIdentity = (value: unknown): value is string => typeof value === "string" && value.length > 0
  && value.length <= 256 && !/[\x00-\x1f\x7f]/u.test(value);
function title(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048 || /[\x00-\x1f\x7f\ud800-\udfff]/u.test(value.replace(/[\u{10000}-\u{10ffff}]/gu, ""))) return;
  const text = value.trim().normalize("NFC");
  // Array.from avoids splitting a surrogate pair at the UTF-16 bound.
  let result = "";
  for (const character of text) { if (result.length + character.length > 128) break; result += character; }
  return result.trim() || undefined;
}
function owned(row: Record<string, unknown>, binding: ConversationIdentityBinding): boolean {
  if (!safeIdentity(row.creator_account_id) || !safeIdentity(row.creator_user_id)) return false;
  return createHash("sha256").update(JSON.stringify(["chatgpt", row.creator_account_id, row.creator_user_id])).digest("hex") === binding.identityKey;
}
function validBinding(value: ConversationIdentityBinding | null | undefined): value is ConversationIdentityBinding {
  return !!value && /^[0-9a-f]{64}$/u.test(value.identityKey) && value.hostKey === LOCAL_HOST;
}
function familyIsBounded(databasePath: string): boolean {
  let bytes = 0;
  for (const suffix of ["", "-wal", "-shm"]) {
    let st;
    try { st = fs.lstatSync(databasePath + suffix); } catch (error) {
      if (suffix && (error as NodeJS.ErrnoException).code === "ENOENT") continue;
      return false;
    }
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || (typeof process.getuid === "function" && st.uid !== process.getuid())) return false;
    bytes += st.size;
    if (bytes > MAX_FAMILY_BYTES) return false;
  }
  return true;
}
/** Exact current task metadata only. Never enumerate threads or read source/history/preview. */
export function readCodexConversationPresentations(
  sessionIds: Iterable<string>, options: CodexConversationReadOptions = {},
): Map<string, CodexConversationPresentation | null> {
  if (!options.enabled) return new Map();
  const ids = [...new Set(sessionIds)];
  const missing = new Map<string, CodexConversationPresentation | null>(ids.map(id => [id, null]));
  if (!ids.length || ids.length > MAX_CURRENT || ids.some(id => !ID.test(id))) return missing;
  try {
    const before = options.readBinding?.();
    if (!validBinding(before)) return missing;
    const databasePath = options.databasePath ?? path.join(os.homedir(), ".codex", "state_5.sqlite");
    if (!path.isAbsolute(databasePath) || path.normalize(databasePath) !== databasePath || !familyIsBounded(databasePath)) return missing;
    const snapshot = options.inspectSnapshot ?? withStableReadonlySqliteSnapshot;
    const result = snapshot(databasePath, (database: MetadataDatabase) => {
      const schema = database.prepare("PRAGMA table_info(threads)").all() as Array<{name?: unknown; pk?: unknown}>;
      const columns = new Set(schema.map(row => row.name));
      const primary = schema.filter(row => row.pk !== 0);
      // A view, heap table, or composite key cannot prove exact unique task lookup.
      if (!REQUIRED.every(column => columns.has(column)) || primary.length !== 1
        || primary[0]?.name !== "id" || primary[0]?.pk !== 1) return missing;
      const hasParent = columns.has("attached_thread_parent_id");
      const hasThreadSource = columns.has("thread_source");
      const textColumn = (column: string, max: number) => `CASE WHEN typeof(${column}) = 'text' THEN substr(${column}, 1, ${max + 1}) END AS ${column}`;
      const query = database.prepare(`SELECT id, ${textColumn("name", 2048)}, ${textColumn("creator_account_id", 256)}, ${textColumn("creator_user_id", 256)}${hasParent ? `, ${textColumn("attached_thread_parent_id", 36)}` : ""}${hasThreadSource ? `, ${textColumn("thread_source", 64)}` : ""} FROM threads WHERE id = ? LIMIT 1`);
      const isNonUserThread = (row: Record<string, unknown>): boolean =>
        row.thread_source === "guardian_review" || row.thread_source === "subagent";
      const read = (id: string): Record<string, unknown> | null => {
        const value = query.get(id);
        if (!value || typeof value !== "object" || Array.isArray(value)) return null;
        const row = value as Record<string, unknown>;
        return row.id === id && owned(row, before) && !isNonUserThread(row) ? row : null;
      };
      const result = new Map(missing);
      for (const id of ids) {
        const row = read(id);
        if (!row) continue;
        const value: CodexConversationPresentation = {id};
        const name = title(row.name);
        if (name) value.title = name;
        const parent = row.attached_thread_parent_id;
        if (hasParent && typeof parent === "string" && ID.test(parent) && parent !== id) {
          const parentRow = read(parent);
          if (parentRow) {
            value.parent_id = parent;
            value.relation = "branch";
            const parentName = title(parentRow.name);
            if (parentName) value.parent_title = parentName;
          }
        }
        result.set(id, value.title || value.parent_id ? value : null);
      }
      return result;
    });
    const after = options.readBinding?.();
    return validBinding(after) && before.identityKey === after.identityKey && before.hostKey === after.hostKey ? result : missing;
  } catch { return missing; }
}
