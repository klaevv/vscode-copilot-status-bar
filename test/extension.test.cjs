const assert = require("node:assert/strict");
const Module = require("node:module");
const { setImmediate } = require("node:timers/promises");
const test = require("node:test");

const CONTEXT_POLL_MS = 5000;
const EXTENSION_PATH = require.resolve("../out/extension.js");

function loadExtension(t, { showContextUsage = true, readContext, readQuota = () => new Promise(() => {}) }) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const updates = [];
  const settings = { showContextUsage };
  let onConfigurationChange;
  const vscode = {
    window: { createOutputChannel: () => ({}) },
    workspace: {
      getConfiguration: () => ({ get: (name, fallback) => (name in settings ? settings[name] : fallback) }),
      onDidChangeConfiguration: (listener) => {
        onConfigurationChange = listener;
        return {};
      },
    },
    commands: { registerCommand: () => ({}) },
    authentication: { onDidChangeSessions: () => ({}) },
  };
  const stubs = {
    vscode,
    "./contextReader": { createContextReader: () => readContext },
    "./logFiles": { supportsContextUsage: () => true },
    "./quotaClient": { readLatestQuota: readQuota },
    "./statusBar": {
      StatusBar: class {
        update(state, _displayMode, usage) { updates.push({ state, usage }); }
        dispose() {}
      },
    },
  };
  delete require.cache[EXTENSION_PATH];
  const load = Module._load;
  const stub = t.mock.method(Module, "_load", function (request, ...rest) {
    return Object.hasOwn(stubs, request) ? stubs[request] : load.call(this, request, ...rest);
  });
  const { activate, deactivate } = require(EXTENSION_PATH);
  stub.mock.restore();
  t.after(() => {
    deactivate();
    delete require.cache[EXTENSION_PATH];
  });

  return {
    updates,
    activate: () => activate({ subscriptions: [] }),
    setShowContextUsage: (value) => {
      settings.showContextUsage = value;
      onConfigurationChange({ affectsConfiguration: (key) => key === "copilotStatusBar.showContextUsage" });
    },
    pollTick: () => t.mock.timers.tick(CONTEXT_POLL_MS),
  };
}

test("local context renders before the first quota refresh settles", async (t) => {
  let settleQuota;
  const quota = new Promise((resolve) => { settleQuota = resolve; });
  const contextUsage = { usedTokens: 1234 };
  const { updates, activate } = loadExtension(t, {
    readContext: async () => ({ kind: "usage", usage: contextUsage }),
    readQuota: () => quota,
  });

  activate();
  await setImmediate();
  assert.deepEqual(updates, [{ state: { kind: "unavailable" }, usage: contextUsage }]);

  settleQuota({ kind: "signedOut" });
  await setImmediate();
  assert.deepEqual(updates.at(-1), { state: { kind: "signedOut" }, usage: contextUsage });
});

test("turning the setting off removes the figure and stops polling", async (t) => {
  let reads = 0;
  const { updates, activate, setShowContextUsage, pollTick } = loadExtension(t, {
    readContext: async () => {
      reads += 1;
      return { kind: "usage", usage: { usedTokens: 1234 } };
    },
  });
  activate();
  await setImmediate();
  assert.equal(updates.at(-1).usage.usedTokens, 1234);

  setShowContextUsage(false);
  assert.equal(updates.at(-1).usage, null);

  const readsBeforeTick = reads;
  pollTick();
  await setImmediate();
  assert.equal(reads, readsBeforeTick);
});

test("a result that arrives after the setting is turned off is dropped", async (t) => {
  let settleRead;
  let isCurrentWhenSettled;
  const { updates, activate, setShowContextUsage } = loadExtension(t, {
    readContext: (isCurrent) => new Promise((resolve) => {
      settleRead = (result) => {
        isCurrentWhenSettled = isCurrent();
        resolve(result);
      };
    }),
  });
  activate();

  setShowContextUsage(false);
  settleRead({ kind: "usage", usage: { usedTokens: 1234 } });
  await setImmediate();

  assert.equal(isCurrentWhenSettled, false);
  assert.ok(updates.every((update) => update.usage === null));
});

test("a read started before the setting was turned off and on again is dropped", async (t) => {
  const reads = [];
  const { updates, activate, setShowContextUsage } = loadExtension(t, {
    readContext: (isCurrent) => new Promise((resolve) => {
      reads.push({ isCurrent, settle: (usedTokens) => resolve({ kind: "usage", usage: { usedTokens } }) });
    }),
  });
  activate();
  const [staleRead] = reads;

  setShowContextUsage(false);
  setShowContextUsage(true);
  staleRead.settle(1111);
  await setImmediate();

  assert.equal(staleRead.isCurrent(), false);
  assert.deepEqual(updates, []);

  reads.at(-1).settle(2222);
  await setImmediate();
  assert.equal(updates.at(-1).usage.usedTokens, 2222);
});

test("turning the setting back on resumes polling and shows the figure", async (t) => {
  let usedTokens = 1000;
  let reads = 0;
  const { updates, activate, setShowContextUsage, pollTick } = loadExtension(t, {
    showContextUsage: false,
    readContext: async () => {
      reads += 1;
      return { kind: "usage", usage: { usedTokens } };
    },
  });
  activate();
  await setImmediate();
  assert.equal(reads, 0);
  assert.ok(updates.every((update) => update.usage === null));

  setShowContextUsage(true);
  await setImmediate();
  assert.equal(updates.at(-1).usage.usedTokens, 1000);

  usedTokens = 2000;
  pollTick();
  await setImmediate();
  assert.equal(updates.at(-1).usage.usedTokens, 2000);
});
