const assert = require("node:assert/strict");
const Module = require("node:module");
const { setImmediate } = require("node:timers/promises");
const test = require("node:test");

test("local context renders before the first quota refresh settles", async (t) => {
  const updates = [];
  let settleQuota;
  const quota = new Promise((resolve) => { settleQuota = resolve; });
  const contextUsage = { usedTokens: 1234 };
  const vscode = {
    window: { createOutputChannel: () => ({}) },
    workspace: {
      getConfiguration: () => ({ get: (name, fallback) => name === "showContextUsage" ? true : fallback }),
      onDidChangeConfiguration: () => ({}),
    },
    commands: { registerCommand: () => ({}) },
    authentication: { onDidChangeSessions: () => ({}) },
  };
  const stubs = {
    vscode,
    "./contextReader": { createContextReader: () => async () => ({ kind: "usage", usage: contextUsage }) },
    "./logFiles": { supportsContextUsage: () => true },
    "./quotaClient": { readLatestQuota: () => quota },
    "./statusBar": {
      StatusBar: class {
        update(state, _displayMode, usage) { updates.push({ state, usage }); }
        dispose() {}
      },
    },
  };
  const load = Module._load;
  const stub = t.mock.method(Module, "_load", function (request, ...rest) {
    return Object.hasOwn(stubs, request) ? stubs[request] : load.call(this, request, ...rest);
  });
  const { activate, deactivate } = require("../out/extension.js");
  stub.mock.restore();
  t.after(deactivate);

  activate({ subscriptions: [] });
  await setImmediate();
  assert.deepEqual(updates, [{ state: { kind: "unavailable" }, usage: contextUsage }]);

  settleQuota({ kind: "signedOut" });
  await setImmediate();
  assert.deepEqual(updates.at(-1), { state: { kind: "signedOut" }, usage: contextUsage });
});
