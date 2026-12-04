const assert = require("node:assert/strict");
const test = require("node:test");
const {
  parseClaudeSessionCwd,
  parseAgentSessionCwd,
  parseAgentSessionLog,
  parseChatSessionLog,
  parseClaudeSessionLog,
  parseCodexSessionCwd,
  parseCodexSessionLog,
  createChatSessionParser,
  createClaudeSessionParser,
  keepTokenFields,
  OversizedChatState,
} = require("../out/contextParser.js");
const { formatContextUsage, formatTokenCount } = require("../out/quotaFormatting.js");

const log = (...entries) => entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
const initial = (requests = []) => ({ kind: 0, v: { requests } });
const at = "2026-01-02T03:04:05.000Z";

test("parseChatSessionLog replays updates", () => {
  const text = log(
    initial(),
    { kind: 2, k: ["requests"], v: [{ timestamp: 5_000 }] },
    { kind: 1, k: ["requests", 0, "promptTokens"], v: 40_000 },
    { kind: 1, k: ["requests", 0, "promptTokens"], v: 96_000 },
    { kind: 1, k: ["requests", 0, "lastCallCompletionTokens"], v: 4_000 },
  );
  assert.deepEqual(parseChatSessionLog(text), { usedTokens: 100_000, at: 5_000 });
});

test("parseChatSessionLog skips a request without tokens and a partial line", () => {
  const text = log(initial([{ promptTokens: 10 }, {}])) + '{"kind":1,"k":["requ';
  assert.deepEqual(parseChatSessionLog(text), { usedTokens: 10 });
});

test("parseChatSessionLog honors truncation and reported usage", () => {
  const truncated = log(initial([{ promptTokens: 1 }, { promptTokens: 2 }]), { kind: 2, k: ["requests"], i: 1 });
  assert.deepEqual(parseChatSessionLog(truncated), { usedTokens: 1 });

  const reported = log(initial([{ promptTokens: 1, contextUsage: { currentTokens: 7 } }]));
  assert.deepEqual(parseChatSessionLog(reported), { usedTokens: 7 });
});

test("parseChatSessionLog ignores a truncation index that is not a usable length", () => {
  const requests = initial([{ promptTokens: 1 }, { promptTokens: 2 }]);
  for (const i of [1.5, 2 ** 32, -1, 5]) {
    assert.deepEqual(parseChatSessionLog(log(requests, { kind: 2, k: ["requests"], i })), { usedTokens: 2 }, `i = ${i}`);
  }
});

test("replay accepts consecutive array writes and ignores writes that leave gaps", () => {
  const text = log(
    initial([{ promptTokens: 1 }]),
    { kind: 1, k: ["requests", 3], v: { promptTokens: 99 } },
    { kind: 1, k: ["requests", 1], v: { promptTokens: 2 } },
  );
  assert.deepEqual(parseChatSessionLog(text), { usedTokens: 2 });
});

test("replay ignores length extensions and honors shrink and delete edits", () => {
  const text = log(
    initial([{ promptTokens: 1 }, { promptTokens: 2 }]),
    { kind: 1, k: ["requests", "length"], v: 4 },
    { kind: 1, k: ["requests", 3], v: { promptTokens: 99 } },
  );
  assert.deepEqual(parseChatSessionLog(text), { usedTokens: 2 });
  assert.deepEqual(parseChatSessionLog(text + log(
    { kind: 1, k: ["requests", "length"], v: 1 },
    { kind: 1, k: ["requests", 1], v: { promptTokens: 3 } },
    { kind: 3, k: ["requests", 1] },
  )), { usedTokens: 1 });
});

test("parseChatSessionLog skips zeroed token placeholders", () => {
  const text = log(
    initial([{ promptTokens: 50, timestamp: 1 }, { promptTokens: 0, contextUsage: { currentTokens: 0 }, timestamp: 2 }]),
  );
  assert.deepEqual(parseChatSessionLog(text), { usedTokens: 50, at: 1 });
});

test("development replay preserves the latest request when its timestamp is absent", () => {
  const text = log(initial([{ promptTokens: 50, timestamp: 1 }, { promptTokens: 75 }]));
  assert.deepEqual(parseChatSessionLog(text), { usedTokens: 75 });
});

test("a chat parser fed piece by piece matches one fed the whole log", () => {
  const pieces = [
    log(initial()),
    log({ kind: 2, k: ["requests"], v: [{ timestamp: 5_000 }] }),
    log({ kind: 1, k: ["requests", 0, "promptTokens"], v: 96_000 }),
  ];
  const parser = createChatSessionParser();
  assert.equal(parser.feed(pieces[0]), null);
  parser.feed(pieces[1]);
  assert.deepEqual(parser.feed(pieces[2]), parseChatSessionLog(pieces.join("")));
});

test("retained chat state keeps token fields and drops conversation text", () => {
  const kept = keepTokenFields({
    sessionId: "s",
    requests: [{
      message: { text: "secret prompt" },
      response: [{ value: "secret reply" }],
      promptTokens: 10,
      timestamp: 1,
      result: { metadata: { promptTokens: 9, outputTokens: 2, toolCallRounds: ["secret"] }, details: "x" },
      contextUsage: { currentTokens: 12, breakdown: ["secret"] },
      modelState: { completedAt: 3, value: "secret" },
    }],
  });
  assert.doesNotMatch(JSON.stringify(kept), /secret|sessionId|details/);
  assert.deepEqual(kept.requests[0], {
    promptTokens: 10,
    timestamp: 1,
    contextUsage: { currentTokens: 12 },
    result: { metadata: { promptTokens: 9, outputTokens: 2 } },
    modelState: { completedAt: 3 },
  });
});

test("a chat parser still applies edits after dropping text between pieces", () => {
  const parser = createChatSessionParser();
  parser.feed(log(initial([{ message: { text: "x".repeat(100_000) }, response: [] }])));
  parser.feed(log({ kind: 2, k: ["requests", 0, "response"], v: [{ value: "reply" }] }));
  parser.feed(log({ kind: 1, k: ["requests", 0, "result"], v: { metadata: { promptTokens: 50 }, details: "d" } }));
  assert.deepEqual(parser.feed(log({ kind: 1, k: ["requests", 0, "result", "metadata", "outputTokens"], v: 5 })), {
    usedTokens: 55,
  });
  parser.feed(log({ kind: 1, k: ["requests", 0], v: { promptTokens: 1, response: ["r"] } }));
  assert.deepEqual(parser.feed(log({ kind: 1, k: ["requests", 0, "promptTokens"], v: 70 })), { usedTokens: 70 });
});

test("a last-entry parser keeps its usage through pieces without one", () => {
  const parser = createClaudeSessionParser();
  parser.feed(log({ type: "assistant", message: { usage: { input_tokens: 7 } } }));
  assert.deepEqual(parser.feed(log({ type: "user" })), { usedTokens: 7 });
});

test("parseChatSessionLog returns null for unusable input", () => {
  assert.equal(parseChatSessionLog(""), null);
  assert.equal(parseChatSessionLog("not json"), null);
  assert.equal(parseChatSessionLog(log(initial())), null);
});

test("parseChatSessionLog ignores prototype paths", () => {
  parseChatSessionLog(log(initial(), { kind: 1, k: ["__proto__", "polluted"], v: true }));
  assert.equal({}.polluted, undefined);
});

test("the chat reader orders completed replies by completion time and excludes in-progress and canceled requests", () => {
  const text = log(initial([
    { promptTokens: 110, lastCallCompletionTokens: 10, completionTokens: 900, modelState: { value: 1, completedAt: 30 } },
    { promptTokens: 200, modelState: { value: 1, completedAt: 20 } },
    { promptTokens: 300, modelState: { value: 0 } },
    { promptTokens: 400, modelState: { value: 2, completedAt: 40 } },
  ]));
  assert.deepEqual(parseChatSessionLog(text), { usedTokens: 120, at: 30 });
});

test("the chat reader drops invalid scalar values before retaining edits or snapshots", () => {
  const request = { promptTokens: 11, timestamp: 5, contextUsage: { currentTokens: { secret: "prompt" } } };
  assert.deepEqual(keepTokenFields({ requests: [request] }), {
    requests: [{ promptTokens: 11, timestamp: 5, contextUsage: {} }],
  });
  const parser = createChatSessionParser();
  parser.feed(log(initial([request])));
  assert.deepEqual(parser.feed(log({ kind: 1, k: ["requests", 0, "contextUsage", "currentTokens"], v: 10.5 })),
    { usedTokens: 11, at: 5 });
});

test("latest-call input is never combined with an unrelated metadata output", () => {
  const text = log(initial([{
    promptTokens: 100,
    completionTokens: 50_000,
    latestModelCall: { outputTokens: 20 },
    result: { metadata: { promptTokens: 1000, outputTokens: 5 } },
  }]));
  assert.deepEqual(parseChatSessionLog(text), { usedTokens: 100 });
});

test("replaying an oversized chat array stops before retaining it", () => {
  const requests = Array.from({ length: 4096 }, () => ({ promptTokens: 7 }));
  const parser = createChatSessionParser();
  assert.throws(() => parseChatSessionLog(log(initial([...requests, {}]))), OversizedChatState);
  parser.feed(log(initial(requests)));
  assert.throws(() => parser.feed(log({ kind: 2, k: ["requests"], v: [{}] })), OversizedChatState);
});

test("interleaving irrelevant payloads with token edits does not change incremental replay", () => {
  const parser = createChatSessionParser();
  parser.feed(log(initial([{ promptTokens: 1 }])));
  for (let limit = 2; limit < 128; limit++) {
    const payload = { data: ["ignored"], length: limit };
    const pieces = [
      { kind: 1, k: ["requests", 0, "response"], v: payload },
      { kind: 1, k: ["requests", 0, "constructor"], v: payload },
      { kind: 1, k: ["requests", 0, "lastCallCompletionTokens"], v: limit },
    ];
    for (const piece of pieces.slice(0, -1)) parser.feed(log(piece));
    assert.deepEqual(parser.feed(log(pieces.at(-1))), { usedTokens: limit + 1 });
  }
});

const modelCall = (usage, extra = {}) => ({ type: "session.usage_record", data: { usage }, ...extra });

test("parseAgentSessionLog takes the latest main-agent model call", () => {
  const main = modelCall({ inputTokens: 21_355, outputTokens: 62, maxPromptTokens: 272_000 }, { timestamp: at });
  const ignored = [
    modelCall({ inputTokens: 5, maxPromptTokens: 50 }, { agentId: "sub" }),
    modelCall({ inputTokens: 5, maxOutputTokens: 4096 }),
    { type: "session.shutdown", data: { currentTokens: 37_101 } },
  ];
  assert.deepEqual(parseAgentSessionLog(log(main, ...ignored)), { usedTokens: 21_417, at: Date.parse(at) });
  assert.equal(parseAgentSessionLog(log(...ignored)), null);
  assert.equal(parseAgentSessionLog("not json"), null);
});

test("parseAgentSessionCwd reads the session start entry", () => {
  const start = { type: "session.start", data: { context: { cwd: "/work/project" } } };
  assert.equal(parseAgentSessionCwd(log(start, modelCall({}))), "/work/project");
  assert.equal(parseAgentSessionCwd(log(modelCall({}))), null);
  assert.equal(parseAgentSessionCwd(""), null);
});

const claudeReply = (usage, extra = {}) => ({ type: "assistant", message: { usage }, ...extra });

test("parseClaudeSessionLog counts cached tokens of the latest main-agent call", () => {
  const usage = {
    input_tokens: 2,
    cache_creation_input_tokens: 7_415,
    cache_read_input_tokens: 12_794,
    output_tokens: 38,
  };
  const text = log(
    claudeReply(usage, { timestamp: at }),
    claudeReply({ input_tokens: 9 }, { isSidechain: true }),
    claudeReply({ input_tokens: 0, output_tokens: 0 }),
  );
  assert.deepEqual(parseClaudeSessionLog(text), { usedTokens: 20_249, at: Date.parse(at) });
});

test("parseClaudeSessionCwd tells the agent from other Claude clients", () => {
  const agent = { entrypoint: "sdk-ts", cwd: "/work/project" };
  assert.equal(parseClaudeSessionCwd(log({ type: "queue-operation" }, agent)), "/work/project");
  assert.equal(parseClaudeSessionCwd(log({ entrypoint: "cli", cwd: "/work/project" })), false);
  assert.equal(parseClaudeSessionCwd(log({ type: "queue-operation" })), null);
});

test("context usage formats as a compact token count", () => {
  assert.equal(formatContextUsage({ usedTokens: 21_417 }), "ctx 21.4k");
  assert.equal(formatTokenCount(950), "950");
  assert.equal(formatTokenCount(999_700), "999.7k");
  assert.equal(formatTokenCount(999_960), "1M");
  assert.equal(formatTokenCount(1_049_793), "1M");
});

const codexMeta = (payload) => ({ type: "session_meta", payload: { cwd: "/work/project", ...payload } });

test("parseCodexSessionCwd accepts only the VS Code agent's own sessions", () => {
  const agent = { originator: "vscode_agent_host", source: "vscode" };
  assert.equal(parseCodexSessionCwd(log(codexMeta(agent))), "/work/project");
  assert.equal(parseCodexSessionCwd(log(codexMeta({ originator: "codex_vscode" }))), false);
  assert.equal(parseCodexSessionCwd(log(codexMeta({ ...agent, source: { subagent: {} } }))), false);
  assert.equal(parseCodexSessionCwd(""), null);
});

test("parseCodexSessionLog takes the latest call's total", () => {
  const tokenCount = (info) => ({ type: "event_msg", timestamp: at, payload: { type: "token_count", info } });
  const text = log(
    tokenCount({ last_token_usage: { total_tokens: 100 } }),
    tokenCount({ last_token_usage: { total_tokens: 31_638 } }),
    tokenCount(null),
  );
  assert.deepEqual(parseCodexSessionLog(text), { usedTokens: 31_638, at: Date.parse(at) });
});
