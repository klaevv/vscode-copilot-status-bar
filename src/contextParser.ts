import { ContextUsage } from "./types";

type JsonObject = Record<string, unknown>;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function child(value: unknown, key: string): unknown {
  return isObject(value) ? value[key] : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function arrayIndex(key: string): number {
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && String(index) === key ? index : Infinity;
}

const ChatEdit = { Initial: 0, Set: 1, Append: 2, Delete: 3 } as const;

function applyEntry(state: JsonObject, entry: JsonObject): void {
  const path = entry.k;
  if (!Array.isArray(path) || path.length === 0) return;
  const keys = path.map(String);
  if (keys.some((key) => FORBIDDEN_KEYS.has(key))) return;

  let target: any = state;
  for (const key of keys.slice(0, -1)) {
    if (Array.isArray(target) && arrayIndex(key) >= target.length) return;
    target = target[key];
    if (typeof target !== "object" || target === null) return;
  }
  const last = keys[keys.length - 1];

  if (Array.isArray(target)) {
    if (last === "length") {
      if (entry.kind === ChatEdit.Set && typeof entry.v === "number" && Number.isSafeInteger(entry.v) &&
          entry.v >= 0 && entry.v < target.length) {
        target.length = entry.v;
      }
      return;
    }
    if (arrayIndex(last) > target.length) return;
  }

  if (entry.kind === ChatEdit.Set) {
    target[last] = entry.v;
  } else if (entry.kind === ChatEdit.Append) {
    const list: unknown[] = Array.isArray(target[last]) ? target[last] : [];
    const truncateTo = entry.i;
    if (Number.isSafeInteger(truncateTo) && (truncateTo as number) >= 0 && (truncateTo as number) < list.length) {
      list.length = truncateTo as number;
    }
    if (Array.isArray(entry.v)) {
      for (const item of entry.v) list.push(item);
    }
    target[last] = list;
  } else if (entry.kind === ChatEdit.Delete) {
    delete target[last];
  }
}

// Nested objects are kept even when empty, so later edits along their paths still apply.
type Shape = { [key: string]: Shape | true };

function project(value: unknown, shape: Shape): unknown {
  if (!isObject(value)) return value;
  const kept: JsonObject = {};
  for (const [key, inner] of Object.entries(shape)) {
    if (!(key in value)) continue;
    if (inner === true) kept[key] = value[key];
    else if (isObject(value[key])) kept[key] = project(value[key], inner);
  }
  return kept;
}

const REQUEST_SHAPE: Shape = {
  promptTokens: true,
  lastCallCompletionTokens: true,
  timestamp: true,
  contextUsage: { currentTokens: true },
  result: { metadata: { promptTokens: true, outputTokens: true } },
  modelState: { completedAt: true },
};

export function keepTokenFields(state: JsonObject | null): JsonObject | null {
  if (!state) return null;
  const requests = state.requests;
  return Array.isArray(requests)
    ? { requests: requests.map((request) => project(request, REQUEST_SHAPE)) }
    : {};
}

function replay(log: string, state: JsonObject | null): JsonObject | null {
  for (const line of log.split("\n")) {
    const entry = parseLine(line);
    if (!entry) continue;
    if (entry.kind === ChatEdit.Initial) {
      state = isObject(entry.v) ? entry.v : null;
    } else if (state) {
      try {
        applyEntry(state, entry);
      } catch {
        continue; // one odd entry must not lose the rest of the session
      }
    }
  }
  return state;
}

function chatUsage(state: JsonObject | null): ContextUsage | null {
  const requests = state?.requests;
  if (!Array.isArray(requests)) return null;

  for (let index = requests.length - 1; index >= 0; index--) {
    const request: unknown = requests[index];
    const resultMetadata = child(child(request, "result"), "metadata");
    const reported = child(request, "contextUsage");
    const promptTokens =
      count(child(request, "promptTokens")) ?? count(child(resultMetadata, "promptTokens"));
    const outputTokens =
      count(child(request, "lastCallCompletionTokens")) ??
      count(child(resultMetadata, "outputTokens")) ??
      0;
    const usedTokens =
      count(child(reported, "currentTokens")) ??
      (promptTokens === undefined ? undefined : promptTokens + outputTokens);
    const placeholderBeforeReply = !usedTokens;
    if (placeholderBeforeReply) continue;

    const at = count(child(child(request, "modelState"), "completedAt")) ?? count(child(request, "timestamp"));
    return { usedTokens, ...(at === undefined ? {} : { at }) };
  }
  return null;
}

export function parseChatSessionLog(log: string): ContextUsage | null {
  return chatUsage(replay(log, null));
}

export interface UsageParser {
  feed(appendedLines: string): ContextUsage | null;
}

export function createChatSessionParser(): UsageParser {
  let state: JsonObject | null = null;
  return {
    feed(lines) {
      state = keepTokenFields(replay(lines, state));
      return chatUsage(state);
    },
  };
}

function lastEntryWins(parse: (log: string) => ContextUsage | null): () => UsageParser {
  return () => {
    let usage: ContextUsage | null = null;
    return { feed: (lines) => (usage = parse(lines) ?? usage) };
  };
}

function parseLine(line: string): JsonObject | null {
  try {
    const value: unknown = JSON.parse(line);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

function timestamp(entry: JsonObject): { at?: number } {
  const at = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
  return Number.isFinite(at) ? { at } : {};
}

export function parseAgentSessionCwd(log: string): string | null {
  const end = log.indexOf("\n");
  const first = parseLine(end === -1 ? log : log.slice(0, end));
  if (first?.type !== "session.start") return null;
  const cwd = child(child(first.data, "context"), "cwd");
  return typeof cwd === "string" && cwd.length > 0 ? cwd : null;
}

// Subagents have their own context; side calls such as title generation carry no prompt limit.
export function parseAgentSessionLog(log: string): ContextUsage | null {
  let usage: ContextUsage | null = null;
  for (const line of log.split("\n")) {
    const event = parseLine(line);
    if (event?.type !== "session.usage_record" || event.agentId) continue;
    const record = child(event.data, "usage");
    const inputTokens = count(child(record, "inputTokens"));
    if (inputTokens === undefined || !count(child(record, "maxPromptTokens"))) continue;
    usage = {
      ...timestamp(event),
      usedTokens: inputTokens + (count(child(record, "outputTokens")) ?? 0),
    };
  }
  return usage;
}

// VS Code's Claude agent runs through the TypeScript SDK; the terminal CLI and
// the Claude Code extension share the directory under other entrypoints.
const CLAUDE_AGENT_ENTRYPOINT = "sdk-ts";

export function parseClaudeSessionCwd(log: string): string | false | null {
  for (const line of log.split("\n")) {
    const entry = parseLine(line);
    if (typeof entry?.entrypoint !== "string") continue;
    if (entry.entrypoint !== CLAUDE_AGENT_ENTRYPOINT) return false;
    if (typeof entry.cwd === "string" && entry.cwd) return entry.cwd;
  }
  return null;
}

export function parseClaudeSessionLog(log: string): ContextUsage | null {
  let usage: ContextUsage | null = null;
  for (const line of log.split("\n")) {
    const entry = parseLine(line);
    if (entry?.type !== "assistant" || entry.isSidechain) continue;
    const tokens = child(entry.message, "usage");
    const usedTokens = [
      "input_tokens",
      "cache_creation_input_tokens",
      "cache_read_input_tokens",
      "output_tokens",
    ].reduce((sum, key) => sum + (count(child(tokens, key)) ?? 0), 0);
    const syntheticMessage = usedTokens === 0;
    if (syntheticMessage) continue;
    usage = { ...timestamp(entry), usedTokens };
  }
  return usage;
}

// VS Code's Codex agent; the Codex CLI and extension use other originators.
const CODEX_AGENT_ORIGINATOR = "vscode_agent_host";

export function parseCodexSessionCwd(log: string): string | false | null {
  const end = log.indexOf("\n");
  const first = parseLine(end === -1 ? log : log.slice(0, end));
  if (first?.type !== "session_meta") return null;
  const originator = child(first.payload, "originator");
  const subagent = child(child(first.payload, "source"), "subagent");
  const cwd = child(first.payload, "cwd");
  return originator === CODEX_AGENT_ORIGINATOR && !subagent && typeof cwd === "string" && cwd ? cwd : false;
}

export function parseCodexSessionLog(log: string): ContextUsage | null {
  let usage: ContextUsage | null = null;
  for (const line of log.split("\n")) {
    const entry = parseLine(line);
    if (entry?.type !== "event_msg" || child(entry.payload, "type") !== "token_count") continue;
    const usedTokens = count(child(child(child(entry.payload, "info"), "last_token_usage"), "total_tokens"));
    if (usedTokens) usage = { ...timestamp(entry), usedTokens };
  }
  return usage;
}

export const createAgentSessionParser = lastEntryWins(parseAgentSessionLog);
export const createClaudeSessionParser = lastEntryWins(parseClaudeSessionLog);
export const createCodexSessionParser = lastEntryWins(parseCodexSessionLog);
