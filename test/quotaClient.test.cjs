const assert = require("node:assert/strict");
const Module = require("node:module");
const test = require("node:test");

// quotaClient's error messages reach the output channel, so they must carry the
// status and a category only: never text from the response body.
const SECRET = "account-secret@example.com";

function loadClient(t) {
  const vscode = {
    version: "1.0.0",
    authentication: { getSession: async () => ({ accessToken: "token" }) },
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

test("a failed quota request is logged as its status and a category", async (t) => {
  for (const [status, category] of [
    [401, "401 unauthorized"],
    [403, "403 forbidden"],
    [404, "404 not found"],
    [429, "429 rate limited"],
    [418, "418 client error"],
    [503, "503 server error"],
    [302, "302 unexpected status"],
  ]) {
    const message = await failure(t, new Response(`{"message":"${SECRET}"}`, { status }));
    assert.equal(message, `Copilot quota request failed: ${category}`);
  }
});

test("a quota response that is not JSON is logged without its text", async (t) => {
  const message = await failure(t, new Response(`<html>${SECRET}</html>`, { status: 200 }));
  assert.equal(message, "Copilot quota response was not valid JSON");
});
