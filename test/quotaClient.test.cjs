const assert = require("node:assert/strict");
const Module = require("node:module");
const test = require("node:test");

const SECRET = "account-secret@example.com";

function loadClient(t, getSession = async () => ({ accessToken: "token" })) {
  const vscode = {
    version: "1.0.0",
    authentication: { getSession },
  };
  const load = Module._load;
  const stub = t.mock.method(Module, "_load", function (request, ...rest) {
    return request === "vscode" ? vscode : load.call(this, request, ...rest);
  });
  delete require.cache[require.resolve("../out/quotaClient.js")];
  const client = require("../out/quotaClient.js");
  stub.mock.restore();
  return client;
}

async function failure(t, response) {
  t.mock.method(globalThis, "fetch", async () => response);
  const { readLatestQuota } = loadClient(t);
  const error = await readLatestQuota().then(() => assert.fail("expected a rejection"), (err) => err);
  assert.doesNotMatch(error.message, /account-secret/, "the message quotes the response body");
  return error.message;
}

test("a failed quota request is logged as its status and a category, and its body is discarded", async (t) => {
  const response = new Response(`{"message":"${SECRET}"}`, { status: 429 });
  assert.equal(await failure(t, response), "Copilot quota request failed: 429 rate limited");
  assert.ok(response.bodyUsed, "the unread body is cancelled");
});

test("a quota response that is not JSON is logged without its text", async (t) => {
  const message = await failure(t, new Response(`<html>${SECRET}</html>`, { status: 200 }));
  assert.equal(message, "Copilot quota response could not be read as JSON");
});

test("a silent lookup without a GitHub session never makes a quota request", async (t) => {
  const getSession = t.mock.fn(async () => undefined);
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("signed out quota lookup called fetch"));
  const { readLatestQuota } = loadClient(t, getSession);
  assert.deepEqual(await readLatestQuota(), { kind: "signedOut" });
  assert.deepEqual(getSession.mock.calls.map(({ arguments: args }) => args), [["github", ["user:email"], { silent: true }]]);
  assert.equal(fetch.mock.callCount(), 0);
});

test("explicit sign-in requests a GitHub session with consent", async (t) => {
  const session = { accessToken: "test-token" };
  const getSession = t.mock.fn(async () => session);
  const { signIn } = loadClient(t, getSession);
  assert.equal(await signIn(), session);
  assert.deepEqual(getSession.mock.calls.map(({ arguments: args }) => args), [["github", ["user:email"], { createIfNone: true }]]);
});

test("quota requests use the quota endpoint and parse the authenticated response", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({
    copilot_plan: "Pro",
    quota_snapshots: {
      premium_interactions: { entitlement: 300, unlimited: false, percent_remaining: 75, overage_permitted: false, overage_count: 0 },
    },
  }));
  const { readLatestQuota } = loadClient(t);
  const { kind, snapshot } = await readLatestQuota();
  assert.equal(kind, "ok");
  assert.equal(snapshot.planName, "Pro");
  assert.equal(snapshot.percentUsed, 25);
  assert.deepEqual(fetch.mock.calls.map(({ arguments: args }) => args), [[
    "https://api.github.com/copilot_internal/user",
    { headers: { Authorization: "Bearer token", "User-Agent": "vscode-copilot-status-bar", "Editor-Version": "vscode/1.0.0" } },
  ]]);
});

test("an HTTP error still reports its status when the response body is absent or cancellation fails", async (t) => {
  const cancel = t.mock.fn(async () => { throw new Error(SECRET); });
  assert.equal(await failure(t, { ok: false, status: 503, body: null }), "Copilot quota request failed: 503 server error");
  assert.equal(await failure(t, { ok: false, status: 401, body: { cancel } }), "Copilot quota request failed: 401 unauthorized");
  assert.equal(cancel.mock.callCount(), 1);
});
