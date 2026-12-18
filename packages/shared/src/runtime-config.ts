export const CODING_LIGHTS_RUNTIME_CONFIG_SCHEMA_VERSION = 1;

export type BreakSchedule = ReturnType<typeof defaultBreakSchedule>;

export function defaultBreakSchedule() {
  return {
    eyeEnabled: false, eyeMinutes: [630, 690, 870, 930, 990, 1050, 1110, 1260, 1320],
    danceEnabled: false, danceMinutes: [1200],
  };
}

export interface CodingLightsRuntimeConfig {
  breakVideoFile: string | null;
  videoMuted: boolean;
  danceEnabled: boolean;
  claudeStatusLineQuotaAccessEnabled: boolean;
  antigravityCliStatusLineQuotaAccessEnabled: boolean;
  antigravityHookAccessEnabled: boolean;
  antigravityConversationMetadataAccessEnabled: boolean;
  codexSessionAccessEnabled: boolean;
  codexQuotaNetworkAccessEnabled: boolean;
  claudeConversationMetadataAccessEnabled: boolean;
  codexConversationMetadataAccessEnabled: boolean;
  grokBuildConversationMetadataAccessEnabled: boolean;
}

export type CodingLightsRuntimeConfigError =
  | "invalid_root"
  | "unsupported_schema"
  | "unsupported_field"
  | "invalid_value";

export type CodingLightsRuntimeConfigParseResult =
  | { ok: true; config: CodingLightsRuntimeConfig }
  | {
      ok: false;
      config: CodingLightsRuntimeConfig;
      error: CodingLightsRuntimeConfigError;
    };

const ROOT_FIELDS = new Set(["schemaVersion", "break", "codex", "claude", "grokBuild", "antigravity"]);
const ANTIGRAVITY_FIELDS = new Set(["cliStatusLineQuotaAccessEnabled", "hookAccessEnabled", "conversationMetadataAccessEnabled"]);
const GROK_BUILD_FIELDS = new Set(["conversationMetadataAccessEnabled"]);
const CLAUDE_FIELDS = new Set([...GROK_BUILD_FIELDS, "statusLineQuotaAccessEnabled"]);
const BREAK_FIELDS = new Set(["videoFile", "danceEnabled", "danceTodayEnabled", "videoMuted", "eyeEnabled", "eyeMinutes", "danceMinutes"]);
const CODEX_FIELDS = new Set([
  "conversationMetadataAccessEnabled",
  "sessionAccessEnabled",
  // Retired input is tolerated so an existing private config remains usable,
  // but it is ignored and never emitted by current writers.
  "localQuotaAccessEnabled",
  "quotaNetworkAccessEnabled",
]);
const PRIVATE_MEDIA_EXTENSIONS = new Set([".m4v", ".mov", ".mp4", ".webm"]);

export function codingLightsRuntimeConfigDefaults(): CodingLightsRuntimeConfig {
  return {
    breakVideoFile: null,
    videoMuted: false,
    danceEnabled: false,
    claudeStatusLineQuotaAccessEnabled: false,
    antigravityCliStatusLineQuotaAccessEnabled: false,
    antigravityHookAccessEnabled: false,
    antigravityConversationMetadataAccessEnabled: false,
    codexSessionAccessEnabled: false,
    codexQuotaNetworkAccessEnabled: false,
    claudeConversationMetadataAccessEnabled: false,
    codexConversationMetadataAccessEnabled: false,
    grokBuildConversationMetadataAccessEnabled: false,
  };
}

export function isPrivateMediaFileName(value: string): boolean {
  if (value.length === 0 || value.length > 128 || value !== value.trim()) return false;
  if (value === "." || value === ".." || value.startsWith(".")) return false;
  if (/[\\/\0\r\n\t]/u.test(value)) return false;

  const dot = value.lastIndexOf(".");
  if (dot <= 0) return false;
  return PRIVATE_MEDIA_EXTENSIONS.has(value.slice(dot).toLowerCase());
}

export function parseCodingLightsRuntimeConfig(
  input: unknown,
): CodingLightsRuntimeConfigParseResult {
  const defaults = codingLightsRuntimeConfigDefaults();
  if (!isRecord(input)) return { ok: false, config: defaults, error: "invalid_root" };
  if (input.schemaVersion !== CODING_LIGHTS_RUNTIME_CONFIG_SCHEMA_VERSION) {
    return { ok: false, config: defaults, error: "unsupported_schema" };
  }
  if (!hasOnlyFields(input, ROOT_FIELDS)) {
    return { ok: false, config: defaults, error: "unsupported_field" };
  }

  const breakConfig = input.break === undefined ? {} : input.break;
  const codexConfig = input.codex === undefined ? {} : input.codex;
  const claudeConfig = input.claude === undefined ? {} : input.claude;
  const grokBuildConfig = input.grokBuild === undefined ? {} : input.grokBuild;
  const antigravityConfig = input.antigravity === undefined ? {} : input.antigravity;
  if (!isRecord(antigravityConfig) || !isRecord(breakConfig) || !isRecord(codexConfig) || !isRecord(claudeConfig) || !isRecord(grokBuildConfig)) {
    return { ok: false, config: defaults, error: "invalid_value" };
  }
  if (!hasOnlyFields(breakConfig, BREAK_FIELDS) || !hasOnlyFields(codexConfig, CODEX_FIELDS)
    || !hasOnlyFields(claudeConfig, CLAUDE_FIELDS) || !hasOnlyFields(grokBuildConfig, GROK_BUILD_FIELDS)
    || !hasOnlyFields(antigravityConfig, ANTIGRAVITY_FIELDS)) {
    return { ok: false, config: defaults, error: "unsupported_field" };
  }

  const videoFile = breakConfig.videoFile;
  if (
    videoFile !== undefined
    && videoFile !== null
    && (typeof videoFile !== "string" || !isPrivateMediaFileName(videoFile))
  ) {
    return { ok: false, config: defaults, error: "invalid_value" };
  }

  // Only the native desktop consumes break schedules (stored in break-settings.json).
  // An invalid legacy schedule in runtime.json must never invalidate adapter permissions.
  // Keep strict validation for non-schedule fields such as videoFile and adapter flags.

  // Match the native reader: accept the older spelling on input, never both.
  if ("danceEnabled" in breakConfig && "danceTodayEnabled" in breakConfig) {
    return { ok: false, config: defaults, error: "invalid_value" };
  }
  const { danceEnabled = breakConfig.danceTodayEnabled } = breakConfig;
  const booleanValues = [
    breakConfig.eyeEnabled,
    claudeConfig.statusLineQuotaAccessEnabled,
    antigravityConfig.cliStatusLineQuotaAccessEnabled,
    breakConfig.videoMuted,
    danceEnabled,
    antigravityConfig.hookAccessEnabled,
    antigravityConfig.conversationMetadataAccessEnabled,
    codexConfig.sessionAccessEnabled,
    codexConfig.localQuotaAccessEnabled,
    codexConfig.quotaNetworkAccessEnabled,
    claudeConfig.conversationMetadataAccessEnabled,
    codexConfig.conversationMetadataAccessEnabled,
    grokBuildConfig.conversationMetadataAccessEnabled,
  ];
  if (booleanValues.some((value) => value !== undefined && typeof value !== "boolean")) {
    return { ok: false, config: defaults, error: "invalid_value" };
  }

  return {
    ok: true,
    config: {
      breakVideoFile: typeof videoFile === "string" ? videoFile : null,
      videoMuted: breakConfig.videoMuted === true,
      danceEnabled: danceEnabled === true,
      claudeStatusLineQuotaAccessEnabled: claudeConfig.statusLineQuotaAccessEnabled === true,
      antigravityCliStatusLineQuotaAccessEnabled: antigravityConfig.cliStatusLineQuotaAccessEnabled === true,
      antigravityHookAccessEnabled: antigravityConfig.hookAccessEnabled === true,
      antigravityConversationMetadataAccessEnabled: antigravityConfig.conversationMetadataAccessEnabled === true,
      codexSessionAccessEnabled: codexConfig.sessionAccessEnabled === true,
      codexQuotaNetworkAccessEnabled: codexConfig.quotaNetworkAccessEnabled === true,
      claudeConversationMetadataAccessEnabled: claudeConfig.conversationMetadataAccessEnabled === true,
      codexConversationMetadataAccessEnabled: codexConfig.conversationMetadataAccessEnabled === true,
      grokBuildConversationMetadataAccessEnabled: grokBuildConfig.conversationMetadataAccessEnabled === true,
    },
  };
}

export function parseCodingLightsRuntimeConfigText(
  text: string,
): CodingLightsRuntimeConfigParseResult {
  try {
    return parseCodingLightsRuntimeConfig(parseJsonWithoutDuplicateKeys(text));
  } catch {
    return {
      ok: false,
      config: codingLightsRuntimeConfigDefaults(),
      error: "invalid_root",
    };
  }
}

export function parseJsonWithoutDuplicateKeys(text: string): unknown {
  let index = 0;
  const skipWhitespace = (): void => {
    while (index < text.length && /[\t\n\r ]/u.test(text[index] ?? "")) index += 1;
  };

  const parseString = (): string => {
    const start = index;
    if (text[index] !== "\"") throw new Error("expected string");
    index += 1;
    while (index < text.length) {
      const character = text[index];
      if (character === "\\") {
        index += 2;
        continue;
      }
      index += 1;
      if (character === "\"") {
        return JSON.parse(text.slice(start, index)) as string;
      }
    }
    throw new Error("unterminated string");
  };

  const parseValue = (depth: number): unknown => {
    if (depth > 32) throw new Error("JSON nesting is too deep");
    skipWhitespace();
    const character = text[index];
    if (character === "{") {
      index += 1;
      skipWhitespace();
      const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      const keys = new Set<string>();
      if (text[index] === "}") {
        index += 1;
        return result;
      }
      while (index < text.length) {
        skipWhitespace();
        const key = parseString();
        if (keys.has(key)) throw new Error("duplicate object key");
        keys.add(key);
        skipWhitespace();
        if (text[index] !== ":") throw new Error("expected colon");
        index += 1;
        result[key] = parseValue(depth + 1);
        skipWhitespace();
        if (text[index] === "}") {
          index += 1;
          return result;
        }
        if (text[index] !== ",") throw new Error("expected comma");
        index += 1;
      }
      throw new Error("unterminated object");
    }
    if (character === "[") {
      index += 1;
      skipWhitespace();
      const result: unknown[] = [];
      if (text[index] === "]") {
        index += 1;
        return result;
      }
      while (index < text.length) {
        result.push(parseValue(depth + 1));
        skipWhitespace();
        if (text[index] === "]") {
          index += 1;
          return result;
        }
        if (text[index] !== ",") throw new Error("expected comma");
        index += 1;
      }
      throw new Error("unterminated array");
    }
    if (character === "\"") return parseString();
    for (const [literal, value] of [["true", true], ["false", false], ["null", null]] as const) {
      if (text.startsWith(literal, index)) {
        index += literal.length;
        return value;
      }
    }
    const number = text.slice(index).match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/u)?.[0];
    if (!number) throw new Error("invalid JSON value");
    index += number.length;
    return JSON.parse(number) as number;
  };

  const value = parseValue(0);
  skipWhitespace();
  if (index !== text.length) throw new Error("unexpected trailing JSON content");
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyFields(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every((field) => allowed.has(field));
}
