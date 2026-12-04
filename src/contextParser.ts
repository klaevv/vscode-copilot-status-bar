import { ContextUsage } from "./types";

type JsonObject = Record<string, unknown>;

const MAX_CHAT_REQUESTS = 4096;
const MAX_DATE_MS = 8.64e15;

export class OversizedChatState extends Error {}
declare const CONTEXT_USAGE_COPILOT_ONLY: boolean | undefined;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function child(value: unknown, key: string): unknown {
  return isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function arrayIndex(key: string): number {
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && String(index) === key ? index : Infinity;
}

const ChatEdit = { Initial: 0, Set: 1, Append: 2, Delete: 3 } as const;

type Shape = { [key: string]: Field };
type Field = Shape | "requests" | "number" | "flag";
const CHAT_SHAPE: Shape = { requests: "requests" };
const REQUEST_SHAPE: Shape = {
  promptTokens: "number",
  lastCallCompletionTokens: "number",
  timestamp: "number",
  isSystemInitiated: "flag",
  contextUsage: { currentTokens: "number" },
  result: { metadata: { promptTokens: "number", outputTokens: "number" } },
  modelState: { value: "number", completedAt: "number" },
};
const COMPLETE_RESPONSE = 1;

function project(value: unknown, field: Field): unknown {
  if (field === "number") return count(value);
  if (field === "flag") return typeof value === "boolean" ? value : undefined;
  if (field === "requests") {
    if (!Array.isArray(value)) return undefined;
    if (value.length > MAX_CHAT_REQUESTS) throw new OversizedChatState();
    return value.map((request: unknown) => project(request, REQUEST_SHAPE));
  }
  if (!isObject(value)) return undefined;
  const kept: JsonObject = {};
  for (const [key, nested] of Object.entries(field)) {
    const projected = project(child(value, key), nested);
    if (projected !== undefined) kept[key] = projected;
  }
  return kept;
}

export function keepTokenFields(state: JsonObject | null): JsonObject | null {
  return state && project(state, CHAT_SHAPE) as JsonObject;
}

function applyEntry(state: JsonObject, entry: JsonObject): void {
  const keys: unknown = entry.k;
  if (!Array.isArray(keys) || keys.length === 0 || keys.length > 5) return;
  let target: JsonObject | unknown[] = state;
  let field: Field = CHAT_SHAPE;
  for (const [index, rawKey] of keys.entries()) {
    if (typeof rawKey !== "string" && typeof rawKey !== "number") return;
    const key = String(rawKey);
    const last = index === keys.length - 1;
    if (Array.isArray(target)) {
      if (last && key === "length" && entry.kind === ChatEdit.Set) {
        const length = count(entry.v);
        if (length !== undefined && length < target.length) target.length = length;
        return;
      }
      const itemIndex = arrayIndex(key);
      if (itemIndex > target.length) return;
      if (last) {
        if (entry.kind === ChatEdit.Delete && itemIndex < target.length) target[itemIndex] = undefined;
        if (entry.kind === ChatEdit.Set) {
          if (itemIndex >= MAX_CHAT_REQUESTS) throw new OversizedChatState();
          target[itemIndex] = project(entry.v, REQUEST_SHAPE);
        }
        return;
      }
      const request: unknown = target[itemIndex];
      if (!isObject(request)) return;
      target = request;
      field = REQUEST_SHAPE;
      continue;
    }
    if (!isObject(field) || !Object.hasOwn(field, key)) return;
    field = field[key] as Field;
    if (last) {
      if (entry.kind === ChatEdit.Delete) delete target[key];
      if (entry.kind === ChatEdit.Set) target[key] = project(entry.v, field);
      if (entry.kind === ChatEdit.Append && field === "requests") {
        const existing = target[key];
        const requests: unknown[] = Array.isArray(existing) ? existing : [];
        const truncateTo = count(entry.i);
        if (truncateTo !== undefined && truncateTo < requests.length) requests.length = truncateTo;
        const appended = project(entry.v, field);
        if (Array.isArray(appended)) {
          if (requests.length + appended.length > MAX_CHAT_REQUESTS) throw new OversizedChatState();
          requests.push(...appended);
        }
        target[key] = requests;
      }
      return;
    }
    const next: unknown = target[key];
    if (!isObject(next) && !Array.isArray(next)) return;
    target = next;
  }
}

function replay(log: string, state: JsonObject | null): JsonObject | null {
  for (const line of log.split("\n")) {
    const entry = parseLine(line);
    if (!entry) continue;
    if (entry.kind === ChatEdit.Initial) {
      state = keepTokenFields(isObject(entry.v) ? entry.v : null);
    } else if (state) {
      applyEntry(state, entry);
    }
  }
  return state;
}

function dateMs(value: unknown): number | undefined {
  const at = count(value);
  return at !== undefined && at <= MAX_DATE_MS ? at : undefined;
}

function chatUsage(state: JsonObject | null): ContextUsage | null {
  const requests = state?.requests;
  if (!Array.isArray(requests)) return null;

  let latest: ContextUsage | null = null;
  const requireCompletion = typeof CONTEXT_USAGE_COPILOT_ONLY !== "undefined" && CONTEXT_USAGE_COPILOT_ONLY;
  for (let index = requests.length - 1; index >= 0; index--) {
    const request: unknown = requests[index];
    const modelState = child(request, "modelState");
    const status = child(modelState, "value");
    if (child(request, "isSystemInitiated") === true || (status !== undefined && status !== COMPLETE_RESPONSE)) continue;
    const reported = count(child(child(request, "contextUsage"), "currentTokens"));
    const metadata = child(child(request, "result"), "metadata");
    const prompt = count(child(request, "promptTokens"));
    const input = prompt ?? count(child(metadata, "promptTokens"));
    const output = prompt === undefined ? count(child(metadata, "outputTokens")) : count(child(request, "lastCallCompletionTokens"));
    const usedTokens = reported ?? (input === undefined ? undefined : count(input + (output ?? 0)));
    if (!usedTokens) continue;

    const recordedCompletion = dateMs(child(modelState, "completedAt"));
    if (requireCompletion && recordedCompletion === undefined) continue;
    const at = recordedCompletion ?? dateMs(child(request, "timestamp"));
    if (at === undefined && !latest) return { usedTokens };
    if (!latest || (at !== undefined && at > (latest.at ?? -Infinity))) {
      latest = { usedTokens, ...(at === undefined ? {} : { at }) };
    }
  }
  return latest;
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
      state = replay(lines, state);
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
    const usedTokens = count(inputTokens + (count(child(record, "outputTokens")) ?? 0));
    if (usedTokens) usage = { ...timestamp(event), usedTokens };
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
    if (syntheticMessage || count(usedTokens) === undefined) continue;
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
export function createClaudeSessionParser(): UsageParser {
  return lastEntryWins(parseClaudeSessionLog)();
}

export function createCodexSessionParser(): UsageParser {
  return lastEntryWins(parseCodexSessionLog)();
}
