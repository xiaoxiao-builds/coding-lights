class DuplicateJsonKeyError extends Error {
  constructor(key, offset) {
    super(`duplicate JSON object key ${JSON.stringify(key)} at character ${offset}`);
    this.name = "DuplicateJsonKeyError";
    this.key = key;
    this.offset = offset;
  }
}

export function assertUniqueJsonObjectKeys(source, onStringValue = () => {}) {
  let cursor = 0;
  const numberPattern = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/uy;

  function syntax(message) {
    throw new SyntaxError(`${message} at character ${cursor}`);
  }

  function skipWhitespace() {
    while (
      source[cursor] === " "
      || source[cursor] === "\t"
      || source[cursor] === "\n"
      || source[cursor] === "\r"
    ) {
      cursor += 1;
    }
  }

  function parseString() {
    if (source[cursor] !== '"') syntax("expected a JSON string");
    cursor += 1;
    let decoded = "";
    while (cursor < source.length) {
      const value = source[cursor];
      if (value === '"') {
        cursor += 1;
        return decoded;
      }
      if (value === "\\") {
        cursor += 1;
        if (cursor >= source.length) syntax("unterminated JSON string escape");
        const escape = source[cursor];
        if (escape === "u") {
          const hex = source.slice(cursor + 1, cursor + 5);
          if (hex.length !== 4 || !/^[0-9a-fA-F]{4}$/u.test(hex)) {
            syntax("invalid JSON Unicode escape");
          }
          decoded += String.fromCharCode(Number.parseInt(hex, 16));
          cursor += 5;
          continue;
        }
        const decodedEscape = {
          '"': '"',
          "\\": "\\",
          "/": "/",
          b: "\b",
          f: "\f",
          n: "\n",
          r: "\r",
          t: "\t",
        }[escape];
        if (decodedEscape === undefined) syntax("invalid JSON string escape");
        decoded += decodedEscape;
        cursor += 1;
        continue;
      }
      if (source.charCodeAt(cursor) <= 0x1f) {
        syntax("unescaped control character in JSON string");
      }
      decoded += value;
      cursor += 1;
    }
    syntax("unterminated JSON string");
  }

  function parseObject(keysPath) {
    cursor += 1;
    skipWhitespace();
    if (source[cursor] === "}") {
      cursor += 1;
      return;
    }
    const keys = new Set();
    while (cursor < source.length) {
      const keyOffset = cursor;
      const key = parseString();
      if (keys.has(key)) throw new DuplicateJsonKeyError(key, keyOffset);
      keys.add(key);
      skipWhitespace();
      if (source[cursor] !== ":") syntax("expected ':' after JSON object key");
      cursor += 1;
      parseValue([...keysPath, key]);
      skipWhitespace();
      if (source[cursor] === "}") {
        cursor += 1;
        return;
      }
      if (source[cursor] !== ",") syntax("expected ',' or '}' in JSON object");
      cursor += 1;
      skipWhitespace();
    }
    syntax("unterminated JSON object");
  }

  function parseArray(keysPath) {
    cursor += 1;
    skipWhitespace();
    if (source[cursor] === "]") {
      cursor += 1;
      return;
    }
    let index = 0;
    while (cursor < source.length) {
      parseValue([...keysPath, index++]);
      skipWhitespace();
      if (source[cursor] === "]") {
        cursor += 1;
        return;
      }
      if (source[cursor] !== ",") syntax("expected ',' or ']' in JSON array");
      cursor += 1;
      skipWhitespace();
    }
    syntax("unterminated JSON array");
  }

  function parseValue(keysPath = []) {
    skipWhitespace();
    const value = source[cursor];
    if (value === "{") {
      parseObject(keysPath);
      return;
    }
    if (value === "[") {
      parseArray(keysPath);
      return;
    }
    if (value === '"') {
      const start = cursor;
      const decoded = parseString();
      onStringValue(keysPath, decoded, start, cursor);
      return;
    }
    for (const literal of ["true", "false", "null"]) {
      if (source.startsWith(literal, cursor)) {
        cursor += literal.length;
        return;
      }
    }
    numberPattern.lastIndex = cursor;
    const number = numberPattern.exec(source);
    if (number) {
      cursor = numberPattern.lastIndex;
      return;
    }
    syntax("expected a JSON value");
  }

  parseValue();
  skipWhitespace();
  if (cursor !== source.length) syntax("unexpected content after JSON value");
}
