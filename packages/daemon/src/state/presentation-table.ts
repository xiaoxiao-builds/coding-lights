import type { ConversationPresentation } from "@coding-lights/shared";
import type { SessionRecord } from "./session-table.js";

export interface PresentationRecord {
  sessionGeneration: string;
  host: string;
  value: ConversationPresentation;
}

export class PresentationTable extends Map<string, PresentationRecord> {
  attach(key: string, session: SessionRecord, value: ConversationPresentation | null): boolean {
    if (value === null) {
      this.delete(key);
      return true;
    }
    if (value.id !== session.presentationHost) return false;
    let bytes = Buffer.byteLength(JSON.stringify(value));
    for (const [other, entry] of this) {
      if (other !== key) bytes += Buffer.byteLength(JSON.stringify(entry.value));
    }
    if (bytes > 32 * 1024) return false;
    this.set(key, {sessionGeneration: session.sessionGeneration, host: value.id, value: {...value}});
    return true;
  }
}
