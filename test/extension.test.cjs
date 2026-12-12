const assert = require("node:assert/strict");
const Module = require("node:module");
const { setImmediate } = require("node:timers/promises");
const test = require("node:test");

const CONTEXT_POLL_MS = 5000;
const DEFAULT = { yellow: 80, red: 90 };
const EXTENSION_PATH = require.resolve("../out/extension.js");

function loadExtension(t, {
  showContextUsage = true,
  extraSettings = {},
  readContext,
  readQuota = () => new Promise(() => {}),
  signIn = async () => {},
  pick = () => undefined,
  input = () => undefined,
} = {}) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const updates = [];
  const handlers = {};
  const executed = [];
  const settings = { showContextUsage, ...extraSettings };
  const makeOutput = () => ({ appendLine: t.mock.fn(), show: t.mock.fn(), dispose: t.mock.fn() });
  const output = makeOutput();
  const createOutputChannel = t.mock.fn(makeOutput);
  createOutputChannel.mock.mockImplementationOnce(() => output);
  const updateSetting = t.mock.fn(async () => {});
  const showQuickPick = t.mock.fn(async (items, options) => pick(items, options));
  const showInputBox = t.mock.fn(async (options) => input(options));
  const showInformationMessage = t.mock.fn(async () => {});
  const disposeStatusBar = t.mock.fn();
  const subscriptions = [];
  let onConfigurationChange;
  let onWorkspaceChange;
  let onSessionChange;
  const vscode = {
    window: { createOutputChannel, showQuickPick, showInputBox, showInformationMessage },
    ConfigurationTarget: { Global: 1 },
    workspace: {
      getConfiguration: (section) => {
        assert.equal(section, "copilotStatusBar");
        return { get: (name, fallback) => (name in settings ? settings[name] : fallback), update: updateSetting };
      },
      onDidChangeConfiguration: (listener) => {
        onConfigurationChange = listener;
        return {};
      },
      onDidChangeWorkspaceFolders: (listener) => {
        onWorkspaceChange = listener;
        return {};
      },
    },
    commands: {
      registerCommand: (name, handler) => ((handlers[name] = handler), {}),
      executeCommand: async (...args) => void executed.push(args),
    },
    authentication: {
      onDidChangeSessions: (listener) => {
        onSessionChange = listener;
        return {};
      },
    },
  };
  const stubs = {
    vscode,
    "./contextReader": { createContextReader: () => readContext },
    "./logFiles": { supportsContextUsage: () => true },
    "./quotaClient": { readLatestQuota: readQuota, signIn },
    "./statusBar": {
      StatusBar: class {
        update(state, displayMode, usage, thresholds) { updates.push({ state, displayMode, usage, thresholds }); }
        dispose() { disposeStatusBar(); }
      },
      createUsageQuickPickItems: () => [{ label: "refresh", action: "setRefreshInterval" }, { label: "settings", action: "openSettings" }],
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
    handlers,
    executed,
    output,
    createOutputChannel,
    updateSetting,
    showQuickPick,
    showInputBox,
    showInformationMessage,
    disposeStatusBar,
    subscriptions,
    activate: () => activate({ subscriptions }),
    deactivate,
    changeWorkspace: () => onWorkspaceChange(),
    changeSession: (id) => onSessionChange({ provider: { id } }),
    setShowContextUsage: (value) => {
      settings.showContextUsage = value;
      onConfigurationChange({ affectsConfiguration: (key) => key === "copilotStatusBar.showContextUsage" });
    },
    setSetting: (name, value) => {
      settings[name] = value;
      onConfigurationChange({ affectsConfiguration: (key) => key === `copilotStatusBar.${name}` });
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
  assert.deepEqual(updates, [{ state: { kind: "unavailable" }, displayMode: "Used", usage: contextUsage, thresholds: DEFAULT }]);

  settleQuota({ kind: "signedOut" });
  await setImmediate();
  assert.deepEqual(updates.at(-1), { state: { kind: "signedOut" }, displayMode: "Used", usage: contextUsage, thresholds: DEFAULT });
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

test("changing a threshold setting re-renders with the new thresholds, and an unusable one falls back to the defaults", async (t) => {
  const { updates, activate, setSetting } = loadExtension(t, {
    showContextUsage: false,
    readQuota: async () => ({ kind: "ok", snapshot: {} }),
  });
  activate();
  await setImmediate();
  assert.deepEqual(updates.at(-1).thresholds, DEFAULT);

  setSetting("yellowThresholdPercent", 40);
  setSetting("redThresholdPercent", 60);
  assert.deepEqual(updates.at(-1).thresholds, { yellow: 40, red: 60 });

  setSetting("yellowThresholdPercent", 70);
  assert.deepEqual(updates.at(-1).thresholds, DEFAULT);
});

test("activation renders with the thresholds already configured", async (t) => {
  const { updates, activate } = loadExtension(t, {
    showContextUsage: false,
    extraSettings: { yellowThresholdPercent: 40, redThresholdPercent: 60 },
    readQuota: async () => ({ kind: "ok", snapshot: {} }),
  });
  activate();
  await setImmediate();
  assert.deepEqual(updates.at(-1).thresholds, { yellow: 40, red: 60 });
});

test("thresholds saved under the pre-rename setting names are ignored", async (t) => {
  const { updates, activate } = loadExtension(t, {
    showContextUsage: false,
    extraSettings: { warningThresholdPercent: 40, errorThresholdPercent: 60 },
    readQuota: async () => ({ kind: "ok", snapshot: {} }),
  });
  activate();
  await setImmediate();
  assert.deepEqual(updates.at(-1).thresholds, DEFAULT);
});

const manifest = require("../package.json");
const SETTINGS_ARGS = ["workbench.action.openSettings", `@ext:${manifest.publisher}.${manifest.name}`];

test("the Open Settings command opens the settings filtered to this extension", async (t) => {
  const { handlers, executed, activate } = loadExtension(t, { showContextUsage: false });
  activate();
  await handlers["copilotStatusBar.openSettings"]();
  assert.deepEqual(executed, [SETTINGS_ARGS]);
});

test("choosing the settings entry in the quota picker opens the settings", async (t) => {
  const { handlers, executed, activate } = loadExtension(t, {
    showContextUsage: false,
    readQuota: async () => ({ kind: "ok", snapshot: {} }),
    pick: (items) => items.find((item) => item.action === "openSettings"),
  });
  activate();
  await setImmediate();
  await handlers["copilotStatusBar.showUsage"]();
  assert.deepEqual(executed, [SETTINGS_ARGS]);
});

test("refresh logs failures and retains the last successful quota until sign-out", async (t) => {
  const snapshot = { percentUsed: 50 };
  const readQuota = t.mock.fn(async () => { throw new Error("quota offline"); });
  const { activate, handlers, output, updates, createOutputChannel, subscriptions } = loadExtension(t, { showContextUsage: false, readQuota });
  activate();
  await setImmediate();
  assert.equal(updates.at(-1).state.kind, "unavailable");
  assert.deepEqual(createOutputChannel.mock.calls[0].arguments, ["Copilot Status Bar"]);
  assert.ok(subscriptions.includes(output));
  assert.match(output.appendLine.mock.calls[0].arguments[0], /\] refresh failed: quota offline$/);
  handlers["copilotStatusBar.showLog"]();
  assert.equal(output.show.mock.callCount(), 1);

  const refresh = handlers["copilotStatusBar.refresh"];
  readQuota.mock.mockImplementationOnce(async () => ({ kind: "ok", snapshot }));
  await refresh();
  assert.deepEqual(updates.at(-1).state, { kind: "ok", snapshot, stale: false });

  readQuota.mock.mockImplementationOnce(async () => Promise.reject("still offline"));
  await refresh();
  assert.deepEqual(updates.at(-1).state, { kind: "ok", snapshot, stale: true });
  assert.match(output.appendLine.mock.calls[1].arguments[0], /\] refresh failed: still offline$/);

  readQuota.mock.mockImplementationOnce(async () => ({ kind: "signedOut" }));
  await refresh();
  assert.deepEqual(updates.at(-1).state, { kind: "signedOut" });
});

test("sign-in finishes before refreshing and only GitHub session changes trigger refresh", async (t) => {
  const session = Promise.withResolvers();
  const signIn = t.mock.fn(() => session.promise);
  const readQuota = t.mock.fn(async () => ({ kind: "signedOut" }));
  const { activate, changeSession, handlers, showInformationMessage, showQuickPick } = loadExtension(t, {
    showContextUsage: false, signIn, readQuota,
  });
  activate();
  await setImmediate();
  await handlers["copilotStatusBar.showUsage"]();
  assert.deepEqual(showInformationMessage.mock.calls[0].arguments, ["No Copilot quota yet. Sign in to GitHub and refresh."]);
  assert.equal(showQuickPick.mock.callCount(), 0);

  const signingIn = handlers["copilotStatusBar.signIn"]();
  assert.equal(signIn.mock.callCount(), 1);
  assert.equal(readQuota.mock.callCount(), 1);
  session.resolve();
  await signingIn;
  assert.equal(readQuota.mock.callCount(), 2);

  changeSession("microsoft");
  assert.equal(readQuota.mock.callCount(), 2);
  changeSession("github");
  assert.equal(readQuota.mock.callCount(), 3);
  await setImmediate();
});

test("rejected sign-in logs a safe message and does not fetch quota", async (t) => {
  const providerDetail = "consent canceled: test-provider-token";
  const signIn = t.mock.fn(async () => { throw new Error(providerDetail); });
  const readQuota = t.mock.fn(async () => ({ kind: "signedOut" }));
  const { activate, handlers, output, updates } = loadExtension(t, { showContextUsage: false, signIn, readQuota });
  activate();
  await setImmediate();
  const previousUpdates = updates.length;

  await handlers["copilotStatusBar.signIn"]();

  assert.equal(signIn.mock.callCount(), 1);
  assert.equal(readQuota.mock.callCount(), 1);
  assert.equal(updates.length, previousUpdates);
  const messages = output.appendLine.mock.calls.map(({ arguments: [message] }) => message);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /^\[.+\] GitHub sign-in did not complete\.$/);
  assert.doesNotMatch(messages[0], /test-provider-token/);
});

test("sign-in completion from a previous activation cannot refresh or log", async (t) => {
  const successful = Promise.withResolvers();
  const rejected = Promise.withResolvers();
  const signIn = t.mock.fn();
  signIn.mock.mockImplementationOnce(() => successful.promise);
  signIn.mock.mockImplementationOnce(() => rejected.promise, 1);
  const readQuota = t.mock.fn(async () => ({ kind: "signedOut" }));
  const { activate, deactivate, handlers, createOutputChannel } = loadExtension(t, { showContextUsage: false, signIn, readQuota });
  activate();
  await setImmediate();
  const success = handlers["copilotStatusBar.signIn"]();
  const failure = handlers["copilotStatusBar.signIn"]();
  deactivate();
  activate();
  await setImmediate();

  successful.resolve();
  rejected.reject(new Error("consent canceled"));
  await Promise.all([success, failure]);

  assert.equal(readQuota.mock.callCount(), 2);
  const channels = createOutputChannel.mock.calls.map(({ result }) => result);
  assert.deepEqual(channels.map((channel) => channel.appendLine.mock.callCount()), [0, 0]);
});

test("a quota refresh that settles after deactivation never updates the disposed status bar", async (t) => {
  const quota = Promise.withResolvers();
  const { activate, deactivate, disposeStatusBar, handlers, updates } = loadExtension(t, {
    showContextUsage: false,
    readQuota: () => quota.promise,
  });
  activate();
  const refresh = handlers["copilotStatusBar.refresh"]();
  deactivate();
  deactivate();
  quota.resolve({ kind: "ok", snapshot: {} });
  await refresh;

  assert.deepEqual(updates, []);
  assert.equal(disposeStatusBar.mock.callCount(), 1);
});

test("reactivation starts with fresh state and discards prior quota and context results", async (t) => {
  const oldSnapshot = { percentUsed: 50 };
  const lateQuota = Promise.withResolvers();
  const failedQuota = Promise.withResolvers();
  const lateContext = Promise.withResolvers();
  const newContext = { usedTokens: 200 };
  const readQuota = t.mock.fn(() => new Promise(() => {}));
  const readContext = t.mock.fn(async () => ({ kind: "usage", usage: newContext }));
  readQuota.mock.mockImplementationOnce(async () => ({ kind: "ok", snapshot: oldSnapshot }));
  readContext.mock.mockImplementationOnce(async () => ({ kind: "usage", usage: { usedTokens: 100 } }));
  const { activate, deactivate, handlers, pollTick, updates, createOutputChannel } = loadExtension(t, { readQuota, readContext });
  activate();
  await setImmediate();
  assert.deepEqual(updates.at(-1), {
    state: { kind: "ok", snapshot: oldSnapshot, stale: false }, displayMode: "Used", usage: { usedTokens: 100 }, thresholds: DEFAULT,
  });

  readQuota.mock.mockImplementationOnce(() => lateQuota.promise);
  const refresh = handlers["copilotStatusBar.refresh"]();
  readQuota.mock.mockImplementationOnce(() => failedQuota.promise);
  const failure = handlers["copilotStatusBar.refresh"]();
  readContext.mock.mockImplementationOnce(() => lateContext.promise);
  pollTick();
  deactivate();
  const previousUpdates = updates.length;
  activate();
  await setImmediate();

  lateQuota.resolve({ kind: "ok", snapshot: oldSnapshot });
  failedQuota.reject(new Error("old quota request failed"));
  lateContext.resolve({ kind: "usage", usage: { usedTokens: 999 } });
  await Promise.all([refresh, failure]);
  await setImmediate();

  assert.deepEqual(updates.slice(previousUpdates), [{
    state: { kind: "unavailable" }, displayMode: "Used", usage: newContext, thresholds: DEFAULT,
  }]);
  const channels = createOutputChannel.mock.calls.map(({ result }) => result);
  assert.equal(channels.length, 2);
  assert.notEqual(channels[0], channels[1]);
  assert.deepEqual(channels.map((channel) => channel.appendLine.mock.callCount()), [0, 0]);
  handlers["copilotStatusBar.showLog"]();
  assert.deepEqual(channels.map((channel) => channel.show.mock.callCount()), [0, 1]);
});

test("reactivation with context usage off keeps the status bar hidden until the first quota refresh settles", async (t) => {
  const readQuota = t.mock.fn(() => new Promise(() => {}));
  readQuota.mock.mockImplementationOnce(async () => ({ kind: "ok", snapshot: {} }));
  const { activate, deactivate, updates } = loadExtension(t, { showContextUsage: false, readQuota });
  activate();
  await setImmediate();
  assert.equal(updates.length, 1);

  deactivate();
  activate();
  await setImmediate();

  assert.equal(updates.length, 1);
});

test("countdown ticks use the display mode without fetching, and interval changes replace both timers", async (t) => {
  const readQuota = t.mock.fn(async () => ({ kind: "ok", snapshot: {} }));
  const readContext = t.mock.fn(async () => ({ kind: "usage", usage: { usedTokens: 400 } }));
  const { activate, deactivate, disposeStatusBar, setSetting, updates } = loadExtension(t, {
    showContextUsage: false,
    extraSettings: { refreshIntervalSeconds: 100, countdownUpdateIntervalSeconds: 40, displayMode: "Remaining" },
    readQuota,
    readContext,
  });
  const tick = (seconds) => t.mock.timers.tick(seconds * 1000);
  activate();
  await setImmediate();
  assert.equal(updates.at(-1).displayMode, "Remaining");
  const initialUpdates = updates.length;
  tick(39);
  await setImmediate();
  assert.equal(updates.length, initialUpdates);
  tick(1);
  assert.equal(updates.length, initialUpdates + 1);
  assert.equal(readQuota.mock.callCount(), 1);

  setSetting("displayMode", "invalid");
  assert.equal(updates.at(-1).displayMode, "Used");
  assert.equal(updates.length, initialUpdates + 2);
  assert.equal(readQuota.mock.callCount(), 1);

  setSetting("refreshIntervalSeconds", 60);
  setSetting("countdownUpdateIntervalSeconds", 30);
  await setImmediate();
  assert.equal(readQuota.mock.callCount(), 3);
  const updatesAfterSettings = updates.length;
  tick(29);
  await setImmediate();
  assert.equal(updates.length, updatesAfterSettings);
  tick(1);
  await setImmediate();
  assert.equal(updates.length, updatesAfterSettings + 1);
  tick(10);
  await setImmediate();
  assert.equal(updates.length, updatesAfterSettings + 1);
  tick(20);
  await setImmediate();
  assert.equal(readQuota.mock.callCount(), 4);
  assert.equal(updates.length, updatesAfterSettings + 3);

  deactivate();
  const contextReads = readContext.mock.callCount();
  tick(120);
  await setImmediate();
  assert.equal(readQuota.mock.callCount(), 4);
  assert.equal(updates.length, updatesAfterSettings + 3);
  assert.equal(readContext.mock.callCount(), contextReads);
  assert.equal(disposeStatusBar.mock.callCount(), 1);
});

test("changing workspace clears the figure and waits for the superseded read before starting another", async (t) => {
  const pending = Promise.withResolvers();
  const readContext = t.mock.fn(async () => ({ kind: "usage", usage: { usedTokens: 300 } }));
  readContext.mock.mockImplementationOnce(async () => ({ kind: "usage", usage: { usedTokens: 100 } }));
  const { activate, changeWorkspace, pollTick, updates } = loadExtension(t, { readContext });
  activate();
  await setImmediate();
  readContext.mock.mockImplementationOnce(() => pending.promise);
  pollTick();
  changeWorkspace();
  assert.equal(updates.at(-1).usage, null);
  assert.equal(readContext.mock.callCount(), 2);
  assert.equal(readContext.mock.calls[1].arguments[0](), false);
  pending.resolve({ kind: "usage", usage: { usedTokens: 200 } });
  await setImmediate();
  assert.equal(updates.at(-1).usage.usedTokens, 300);
  assert.ok(updates.every(({ usage }) => usage?.usedTokens !== 200));
});

test("the quota picker opens the labeled refresh presets, marks the active interval, and saves the selection", async (t) => {
  const { activate, handlers, showQuickPick, updateSetting } = loadExtension(t, {
    showContextUsage: false,
    readQuota: async () => ({ kind: "ok", snapshot: {} }),
    pick: (items) => items.find((item) => item.action === "setRefreshInterval" || item.seconds === 3600),
  });
  activate();
  await setImmediate();
  await handlers["copilotStatusBar.showUsage"]();
  assert.equal(showQuickPick.mock.callCount(), 2);
  assert.deepEqual(showQuickPick.mock.calls[0].arguments[1], { title: "Copilot Quota", placeHolder: "Premium request quota" });
  const [presets, options] = showQuickPick.mock.calls[1].arguments;
  assert.deepEqual(presets.map(({ label, description }) => [label, description]), [
    ["1m", undefined], ["5m", "current"], ["10m", undefined], ["15m", undefined],
    ["30m", undefined], ["1h", undefined], ["Custom…", undefined],
  ]);
  assert.deepEqual(options, { title: "Copilot Status Bar: Refresh Interval", placeHolder: "How often to refresh the Copilot quota from GitHub" });
  assert.deepEqual(updateSetting.mock.calls.map(({ arguments: args }) => args), [["refreshIntervalSeconds", 3600, 1]]);
});

test("a custom interval is validated and persisted only after input is accepted", async (t) => {
  let choice;
  let entered;
  const { activate, handlers, showInputBox, updateSetting } = loadExtension(t, {
    showContextUsage: false,
    extraSettings: { refreshIntervalSeconds: 125 },
    pick: (items) => items.find((item) => item.label === choice),
    input: () => entered,
  });
  activate();
  const setInterval = handlers["copilotStatusBar.setRefreshInterval"];
  await setInterval();
  assert.equal(showInputBox.mock.callCount(), 0);
  assert.equal(updateSetting.mock.callCount(), 0);

  choice = "Custom…";
  await setInterval();
  const [options] = showInputBox.mock.calls[0].arguments;
  assert.equal(options.title, "Refresh interval in seconds");
  assert.equal(options.value, "125");
  assert.match(options.validateInput("59"), /60 to 86400/);
  assert.equal(options.validateInput("125"), undefined);
  assert.equal(updateSetting.mock.callCount(), 0);

  entered = "180";
  await setInterval();
  assert.deepEqual(updateSetting.mock.calls.map(({ arguments: args }) => args), [["refreshIntervalSeconds", 180, 1]]);
});

test("context polling marks delayed or incomplete results stale and updates reply identity even at the same count", async (t) => {
  const pending = Promise.withResolvers();
  const readContext = t.mock.fn(async () => ({ kind: "usage", usage: { usedTokens: 200 } }));
  readContext.mock.mockImplementationOnce(() => pending.promise);
  const { activate, pollTick, updates } = loadExtension(t, { readContext });
  activate();
  pollTick();
  assert.equal(readContext.mock.callCount(), 1);
  pending.resolve({ kind: "usage", usage: { usedTokens: 200 } });
  await setImmediate();
  assert.equal(updates.at(-1).usage.usedTokens, 200);

  pollTick();
  await setImmediate();
  assert.equal(readContext.mock.callCount(), 2);
  assert.equal(updates.length, 1);

  readContext.mock.mockImplementationOnce(async () => ({ kind: "incomplete" }));
  pollTick();
  await setImmediate();
  assert.equal(updates.at(-1).usage.stale, true);

  readContext.mock.mockImplementationOnce(async () => ({
    kind: "usage", usage: { usedTokens: 200, at: 123, source: "Copilot agent" },
  }));
  pollTick();
  await setImmediate();
  assert.deepEqual(updates.at(-1).usage, { usedTokens: 200, at: 123, source: "Copilot agent" });

  const delayed = Promise.withResolvers();
  readContext.mock.mockImplementationOnce(() => delayed.promise);
  pollTick();
  pollTick();
  assert.equal(updates.at(-1).usage.stale, true);
  delayed.resolve({ kind: "usage", usage: { usedTokens: 250 } });
  await setImmediate();
  assert.equal(updates.at(-1).usage.usedTokens, 250);
});

test("newer partial context updates the stale figure without moving backwards", async (t) => {
  const partial = (usedTokens, at) => ({ kind: "incomplete", usage: { usedTokens, at, source: "VS Code chat" } });
  const readContext = t.mock.fn(async () => partial(100, 1000));
  const { activate, pollTick, updates } = loadExtension(t, { readContext });
  activate();
  await setImmediate();
  assert.deepEqual(updates.at(-1).usage, { ...partial(100, 1000).usage, stale: true });

  readContext.mock.mockImplementationOnce(async () => partial(200, 2000));
  pollTick();
  await setImmediate();
  assert.deepEqual(updates.at(-1).usage, { ...partial(200, 2000).usage, stale: true });

  const rendered = updates.length;
  readContext.mock.mockImplementationOnce(async () => partial(100, 1000));
  pollTick();
  await setImmediate();
  assert.equal(updates.length, rendered);
});

test("a stale undated count refreshes only from the same file and never displaces a dated count", async (t) => {
  const undated = (usedTokens, undatedFile, source = "VS Code chat") =>
    ({ kind: "incomplete", usage: { usedTokens, source }, undatedFile });
  const readContext = t.mock.fn(async () => undated(100, "file-a"));
  const { activate, pollTick, updates } = loadExtension(t, { readContext });
  activate();
  await setImmediate();
  assert.deepEqual(updates.at(-1).usage, { usedTokens: 100, source: "VS Code chat", stale: true });

  readContext.mock.mockImplementationOnce(async () => undated(150, "file-a"));
  pollTick();
  await setImmediate();
  assert.equal(updates.at(-1).usage.usedTokens, 150);

  const rendered = updates.length;
  readContext.mock.mockImplementationOnce(async () => undated(999, "file-b"));
  pollTick();
  await setImmediate();
  readContext.mock.mockImplementationOnce(async () => undated(999, "file-a", "Copilot agent"));
  pollTick();
  await setImmediate();
  assert.equal(updates.length, rendered);
  assert.equal(updates.at(-1).usage.usedTokens, 150);

  readContext.mock.mockImplementationOnce(async () => ({
    kind: "incomplete", usage: { usedTokens: 300, at: 3000, source: "VS Code chat" }, undatedFile: undefined,
  }));
  pollTick();
  await setImmediate();
  readContext.mock.mockImplementationOnce(async () => undated(400, "file-a"));
  pollTick();
  await setImmediate();
  assert.equal(updates.at(-1).usage.usedTokens, 300);
});

test("a successful poll that moves to another undated file with the same count lets that file refresh later", async (t) => {
  const undated = (kind, usedTokens, undatedFile) => ({ kind, usage: { usedTokens, source: "VS Code chat" }, undatedFile });
  const readContext = t.mock.fn(async () => undated("usage", 100, "file-a"));
  const { activate, pollTick, updates } = loadExtension(t, { readContext });
  activate();
  await setImmediate();
  readContext.mock.mockImplementationOnce(async () => undated("usage", 100, "file-b"));
  pollTick();
  await setImmediate();
  readContext.mock.mockImplementationOnce(async () => undated("incomplete", 150, "file-b"));
  pollTick();
  await setImmediate();
  assert.equal(updates.at(-1).usage.usedTokens, 150);
});
