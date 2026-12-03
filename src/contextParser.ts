import { ContextUsage } from "./types";

// Parses session logs into context usage. Each format is internal to the tool
// that writes it and may change; anything unrecognized yields null instead of a
// guess.

type JsonObject = Record<string, unknown>;

// A replayed log names the keys it sets, so these are refused: a crafted log
// must not reach an object's prototype (ARCHITECTURE.md, "What is at stake").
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

// Log entries: 0 = initial state, 1 = set, 2 = append (after truncating to `i`), 3 = delete.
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
      if (entry.kind === 1 && typeof entry.v === "number" && Number.isSafeInteger(entry.v) &&
          entry.v >= 0 && entry.v < target.length) {
        target.length = entry.v;
      }
      return;
    }
    if (arrayIndex(last) > target.length) return;
  }

  if (entry.kind === 1) {
    target[last] = entry.v;
  } else if (entry.kind === 2) {
    const list: unknown[] = Array.isArray(target[last]) ? target[last] : [];
    // Truncation only ever shortens; a fractional or huge index is ignored.
    const length = entry.i;
    if (Number.isSafeInteger(length) && (length as number) >= 0 && (length as number) < list.length) {
      list.length = length as number;
    }
    if (Array.isArray(entry.v)) {
      for (const item of entry.v) list.push(item);
    }
    target[last] = list;
  } else if (entry.kind === 3) {
    delete target[last];
  }
}

// Copies `value` keeping only the listed fields; nested objects are kept (even
// if empty) so later edits along these paths still apply.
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

// What `chatUsage` reads from each request. Everything else, including the
// conversation text, is dropped after each read so it is not held in memory.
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

// Applies `log` on top of `state`, which is updated in place.
function replay(log: string, state: JsonObject | null): JsonObject | null {
  for (const line of log.split("\n")) {
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // blank or partially written line
    }
    if (!isObject(entry)) continue;
    if (entry.kind === 0) {
      state = isObject(entry.v) ? entry.v : null;
    } else if (state) {
      try {
        applyEntry(state, entry);
      } catch {
        // one odd entry must not lose the rest of the session
      }
    }
  }
  return state;
}

// Returns the usage of the latest request that reported tokens, or null.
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
    if (!usedTokens) continue; // zeroed placeholders before the reply

    const at = count(child(child(request, "modelState"), "completedAt")) ?? count(child(request, "timestamp"));
    return { usedTokens, ...(at === undefined ? {} : { at }) };
  }
  return null;
}

export function parseChatSessionLog(log: string): ContextUsage | null {
  return chatUsage(replay(log, null));
}

// Reads a log a piece at a time: each `feed` gets the complete lines appended
// since the last one and returns the usage of the whole log so far.
export interface UsageParser {
  feed(lines: string): ContextUsage | null;
}

// A VS Code chat session log is a series of edits, so the replayed state is kept between pieces.
export function createChatSessionParser(): UsageParser {
  let state: JsonObject | null = null;
  return {
    feed(lines) {
      state = keepTokenFields(replay(lines, state));
      return chatUsage(state);
    },
  };
}

// For logs whose latest usage entry wins, a piece without one keeps the last.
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
    return null; // blank or partially written line
  }
}

function timestamp(entry: JsonObject): { at?: number } {
  const at = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
  return Number.isFinite(at) ? { at } : {};
}

// The working directory an agent session was started in.
export function parseAgentSessionCwd(log: string): string | null {
  const end = log.indexOf("\n");
  const first = parseLine(end === -1 ? log : log.slice(0, end));
  if (first?.type !== "session.start") return null;
  const cwd = child(child(first.data, "context"), "cwd");
  return typeof cwd === "string" && cwd.length > 0 ? cwd : null;
}

// Each model call records its token usage; the latest main-agent call is the
// current context. Subagents have their own context, and side calls such as
// title generation carry no prompt limit.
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

// The working directory of a Claude agent session; false for other Claude
// clients, or null if the log cannot be classified yet.
export function parseClaudeSessionCwd(log: string): string | false | null {
  for (const line of log.split("\n")) {
    const entry = parseLine(line);
    if (typeof entry?.entrypoint !== "string") continue;
    if (entry.entrypoint !== CLAUDE_AGENT_ENTRYPOINT) return false;
    if (typeof entry.cwd === "string" && entry.cwd) return entry.cwd;
  }
  return null;
}

// Context is everything the latest main-agent call sent and received, including
// cached input. VS Code's widget leaves cached tokens out, so the two differ.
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
    if (usedTokens === 0) continue; // synthetic messages report no usage
    usage = { ...timestamp(entry), usedTokens };
  }
  return usage;
}

// VS Code's Codex agent; the Codex CLI and extension use other originators.
const CODEX_AGENT_ORIGINATOR = "vscode_agent_host";

// The working directory of a Codex agent session; false for other Codex clients
// and subagents, or null if the log cannot be classified yet.
export function parseCodexSessionCwd(log: string): string | false | null {
  const end = log.indexOf("\n");
  const first = parseLine(end === -1 ? log : log.slice(0, end));
  if (first?.type !== "session_meta") return null;
  const originator = child(first.payload, "originator");
  const subagent = child(child(first.payload, "source"), "subagent");
  const cwd = child(first.payload, "cwd");
  return originator === CODEX_AGENT_ORIGINATOR && !subagent && typeof cwd === "string" && cwd ? cwd : false;
}

// Codex logs the token usage of each model call.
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
