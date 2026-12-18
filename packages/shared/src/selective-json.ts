import { isUtf8 } from "node:buffer";

export const JSON_INTEGER = Symbol("selected JSON integer");

export interface JsonStringToken {
  start: number;
  end: number;
}

export type JsonStringDecoder = (token: string, kind?: "key" | "value") => unknown;

export interface SelectiveJsonCursorOptions {
  maxDepth?: number;
  maxKeyBytes?: number;
}

export interface SelectCurrentJsonOptions {
  maxBytes?: number;
  maxDepth?: number;
  maxArray?: number;
  decode?: JsonStringDecoder;
  discardInvalidShapes?: boolean;
}

const isWhite = (b: number | undefined): boolean => b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;
const isDigit = (b: number | undefined): boolean => b !== undefined && b >= 0x30 && b <= 0x39;
const isHex = (b: number | undefined): boolean =>
  b !== undefined && (isDigit(b) || (b >= 0x41 && b <= 0x46) || (b >= 0x61 && b <= 0x66));

function defaultDecodeString(token: string): string {
  const value = JSON.parse(token) as unknown;
  if (typeof value !== "string") throw new SyntaxError("JSON string decoder returned a non-string");
  return value;
}

/**
 * Byte-level JSON cursor that validates UTF-8 and JSON syntax across the whole
 * document while decoding only explicitly selected keys and values so skipped
 * private fields are never materialized as JavaScript strings.
 */
export class SelectiveJsonCursor {
  offset = 0;
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private readonly maxDepth: number;
  private readonly maxKeyBytes: number;

  constructor(
    readonly buffer: Buffer,
    private readonly decodeStringToken: JsonStringDecoder = defaultDecodeString,
    options: SelectiveJsonCursorOptions = {},
  ) {
    this.maxDepth = options.maxDepth ?? 64;
    this.maxKeyBytes = options.maxKeyBytes ?? 1024;
  }

  readObject(readEntry: (key: JsonStringToken, depth: number) => void, depth = 0): void {
    this.assertDepth(depth);
    this.expectByte(0x7b);
    this.skipWhitespace();
    if (this.consumeByte(0x7d)) return;
    while (true) {
      const key = this.readStringToken();
      if (key.end - key.start > this.maxKeyBytes) {
        throw new SyntaxError("JSON object key exceeds bound");
      }
      this.expectByte(0x3a);
      readEntry(key, depth + 1);
      this.skipWhitespace();
      if (this.consumeByte(0x7d)) return;
      this.expectByte(0x2c);
    }
  }

  readArray(readItem: (depth: number) => void, depth = 0): void {
    this.assertDepth(depth);
    this.expectByte(0x5b);
    this.skipWhitespace();
    if (this.consumeByte(0x5d)) return;
    while (true) {
      readItem(depth + 1);
      this.skipWhitespace();
      if (this.consumeByte(0x5d)) return;
      this.expectByte(0x2c);
    }
  }

  skipValue(depth: number): void {
    this.assertDepth(depth);
    this.skipWhitespace();
    const byte = this.buffer[this.offset];
    if (byte === 0x7b) {
      this.readObject((_key, childDepth) => this.skipValue(childDepth), depth);
    } else if (byte === 0x5b) {
      this.readArray((childDepth) => this.skipValue(childDepth), depth);
    } else if (byte === 0x22) {
      this.readStringToken();
    } else {
      this.readPrimitive(false);
    }
  }

  readSelectedStringValue(depth: number, maxTokenBytes: number): string | null {
    if (!this.nextValueIs(0x22)) {
      this.skipValue(depth);
      return null;
    }
    return this.readDecodedString(maxTokenBytes);
  }

  readSelectedPrimitive(): string {
    this.skipWhitespace();
    return this.readPrimitive(false);
  }

  readDecodedString(maxTokenBytes: number): string {
    return this.decodeToken(this.readStringToken(), maxTokenBytes);
  }

  decodeKey(token: JsonStringToken, maxTokenBytes: number): string {
    return this.decodeToken(token, maxTokenBytes);
  }

  tokenEqualsAscii(token: JsonStringToken, expected: string): boolean {
    if (token.end - token.start !== expected.length + 2) return false;
    if (this.buffer[token.start] !== 0x22 || this.buffer[token.end - 1] !== 0x22) return false;
    for (let i = 0; i < expected.length; i += 1) {
      if (this.buffer[token.start + 1 + i] !== expected.charCodeAt(i)) return false;
    }
    return true;
  }

  nextValueIs(byte: number): boolean {
    this.skipWhitespace();
    return this.buffer[this.offset] === byte;
  }

  expectEnd(): void {
    this.skipWhitespace();
    if (this.offset !== this.buffer.length) throw new SyntaxError("Trailing JSON data");
  }

  readStringToken(): JsonStringToken {
    this.skipWhitespace();
    if (this.buffer[this.offset] !== 0x22) throw new SyntaxError("Expected JSON string");
    const start = this.offset;
    this.offset += 1;
    while (this.offset < this.buffer.length) {
      const byte = this.buffer[this.offset++];
      if (byte === 0x22) return { start, end: this.offset };
      if (byte < 0x20) throw new SyntaxError("Control byte in JSON string");
      if (byte !== 0x5c) continue;
      const escaped = this.buffer[this.offset++];
      if (escaped === 0x75) {
        for (let i = 0; i < 4; i += 1) {
          if (!isHex(this.buffer[this.offset++])) throw new SyntaxError("Invalid Unicode escape");
        }
      } else if (
        escaped !== 0x22 && escaped !== 0x2f && escaped !== 0x5c
        && escaped !== 0x62 && escaped !== 0x66 && escaped !== 0x6e
        && escaped !== 0x72 && escaped !== 0x74
      ) {
        throw new SyntaxError("Invalid JSON string escape");
      }
    }
    throw new SyntaxError("Unterminated JSON string");
  }

  readPrimitive(integerOnly: boolean): string {
    const start = this.offset;
    const byte = this.buffer[this.offset];
    if (byte === 0x74 || byte === 0x66 || byte === 0x6e) {
      if (integerOnly) throw new SyntaxError("Expected JSON integer");
      const token = byte === 0x74 ? "true" : byte === 0x66 ? "false" : "null";
      for (let i = 0; i < token.length; i += 1) {
        if (this.buffer[this.offset++] !== token.charCodeAt(i)) throw new SyntaxError("Invalid JSON literal");
      }
      return token;
    }
    if (this.buffer[this.offset] === 0x2d) this.offset += 1;
    if (!isDigit(this.buffer[this.offset])) throw new SyntaxError("Expected JSON number");
    if (this.buffer[this.offset++] !== 0x30) {
      while (isDigit(this.buffer[this.offset])) this.offset += 1;
    }
    if (this.buffer[this.offset] === 0x2e) {
      if (integerOnly) throw new SyntaxError("Expected JSON integer");
      this.offset += 1;
      if (!isDigit(this.buffer[this.offset])) throw new SyntaxError("Invalid JSON fraction");
      while (isDigit(this.buffer[this.offset])) this.offset += 1;
    }
    if (this.buffer[this.offset] === 0x45 || this.buffer[this.offset] === 0x65) {
      if (integerOnly) throw new SyntaxError("Expected JSON integer");
      this.offset += 1;
      if (this.buffer[this.offset] === 0x2b || this.buffer[this.offset] === 0x2d) this.offset += 1;
      if (!isDigit(this.buffer[this.offset])) throw new SyntaxError("Invalid JSON exponent");
      while (isDigit(this.buffer[this.offset])) this.offset += 1;
    }
    if (this.offset - start > 128) throw new SyntaxError("JSON primitive exceeds bound");
    return this.buffer.subarray(start, this.offset).toString("ascii");
  }

  skipWhitespace(): void {
    while (isWhite(this.buffer[this.offset])) this.offset += 1;
  }

  assertDepth(depth: number): void {
    if (depth > this.maxDepth) throw new SyntaxError("JSON nesting exceeds bound");
  }

  private decodeToken(token: JsonStringToken, maxTokenBytes: number): string {
    if (token.end - token.start > maxTokenBytes) {
      throw new SyntaxError("Selected JSON string exceeds bound");
    }
    const source = this.decoder.decode(this.buffer.subarray(token.start, token.end));
    const decoded = this.decodeStringToken(source, "value");
    if (typeof decoded !== "string") throw new SyntaxError("JSON decoder returned a non-string");
    return decoded;
  }

  private expectByte(expected: number): void {
    this.skipWhitespace();
    if (this.buffer[this.offset] !== expected) throw new SyntaxError("Invalid JSON structure");
    this.offset += 1;
  }

  private consumeByte(expected: number): boolean {
    if (this.buffer[this.offset] !== expected) return false;
    this.offset += 1;
    return true;
  }
}

/** Validate an entire JSON document while decoding only schema-selected fields. */
export function selectCurrentJson(
  raw: Uint8Array,
  schema: unknown,
  {
    maxBytes = 256 * 1024,
    maxDepth = 32,
    maxArray = 1024,
    decode = (token: string) => JSON.parse(token),
    discardInvalidShapes = false,
  }: SelectCurrentJsonOptions = {},
): unknown {
  if (!(raw instanceof Uint8Array) || !raw.length || raw.length > maxBytes || !isUtf8(raw)) return null;
  const bytes = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  const cursor = new SelectiveJsonCursor(bytes, decode, { maxDepth, maxKeyBytes: maxBytes });

  function readValue(selection: unknown, depth: number): unknown {
    cursor.assertDepth(depth);
    cursor.skipWhitespace();
    const byte = bytes[cursor.offset];
    if (byte === 0x6e) {
      cursor.readPrimitive(false);
      return selection === undefined ? undefined : null;
    }
    if (byte === 0x7b) {
      const validSelection = selection === undefined
        || (typeof selection === "object" && selection !== null && !Array.isArray(selection));
      if (!validSelection) {
        if (!discardInvalidShapes) throw new SyntaxError("Unexpected JSON object");
      }
      const record = validSelection && selection !== undefined ? selection as Record<string, unknown> : null;
      const out: Record<string, unknown> | undefined = record ? Object.create(null) : undefined;
      cursor.readObject((keyToken, childDepth) => {
        const key = record ? (decode(bytes.toString("utf8", keyToken.start, keyToken.end), "key") as string) : undefined;
        const selected = key !== undefined && record !== null && Object.hasOwn(record, key);
        if (selected && out && Object.hasOwn(out, key)) throw new SyntaxError("Duplicate selected JSON key");
        const member = readValue(selected && record ? record[key] : undefined, childDepth);
        if (selected && out && key !== undefined) out[key] = member;
      }, depth);
      return out;
    }
    if (byte === 0x5b) {
      if (selection !== undefined && !Array.isArray(selection)) {
        if (!discardInvalidShapes) throw new SyntaxError("Unexpected JSON array");
        cursor.skipValue(depth);
        return undefined;
      }
      const out: unknown[] | undefined = selection === undefined ? undefined : [];
      let count = 0;
      cursor.readArray((childDepth) => {
        if (++count > maxArray) throw new SyntaxError("JSON array exceeds bound");
        const member = readValue(Array.isArray(selection) ? selection[0] : undefined, childDepth);
        out?.push(member);
      }, depth);
      return out;
    }
    if (selection !== undefined && selection !== true && selection !== JSON_INTEGER) {
      if (!discardInvalidShapes) throw new SyntaxError("Unexpected JSON primitive");
      cursor.skipValue(depth);
      return undefined;
    }
    if (byte === 0x22) {
      if (selection === JSON_INTEGER) throw new SyntaxError("Expected JSON integer");
      const token = cursor.readStringToken();
      return selection === undefined ? undefined : decode(bytes.toString("utf8", token.start, token.end), "value");
    }
    const token = cursor.readPrimitive(selection === JSON_INTEGER);
    return selection === undefined ? undefined : decode(token, "value");
  }

  try {
    const out = readValue(schema, 0);
    cursor.expectEnd();
    return out;
  } catch {
    return null;
  }
}
