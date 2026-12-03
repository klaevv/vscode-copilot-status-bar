import * as vscode from "vscode";
import { describeQuotaFailure, parseCopilotUserResponse } from "./quotaParser";
import { QuotaSnapshot } from "./types";

// The one egress: GitHub auth and the quota request. The token stays in this
// module and goes only to QUOTA_URL.

const GITHUB_AUTH_PROVIDER_ID = "github";
const GITHUB_SCOPES = ["user:email"];
const QUOTA_URL = "https://api.github.com/copilot_internal/user";
const USER_AGENT = "vscode-copilot-status-bar";

export async function getSilentGitHubSession(): Promise<vscode.AuthenticationSession | undefined> {
  return vscode.authentication.getSession(GITHUB_AUTH_PROVIDER_ID, GITHUB_SCOPES, { silent: true });
}

export async function signIn(): Promise<vscode.AuthenticationSession | undefined> {
  return vscode.authentication.getSession(GITHUB_AUTH_PROVIDER_ID, GITHUB_SCOPES, { createIfNone: true });
}

async function fetchQuotaSnapshot(githubAccessToken: string): Promise<QuotaSnapshot> {
  const res = await fetch(QUOTA_URL, {
    headers: {
      Authorization: `Bearer ${githubAccessToken}`,
      "User-Agent": USER_AGENT,
      "Editor-Version": `vscode/${vscode.version}`,
    },
  });
  // Errors reach the log, so they carry the status and a category, never body
  // text. JSON.parse quotes the start of its input in its own errors.
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`Copilot quota request failed: ${describeQuotaFailure(res.status)}`);
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new Error("Copilot quota response could not be read as JSON");
  }
  return parseCopilotUserResponse(body);
}

// Returns null only when signed out; throws on transient fetch failures so
// callers can distinguish "no session" from "temporary error" and keep stale data.
export async function readLatestQuota(): Promise<QuotaSnapshot | null> {
  const session = await getSilentGitHubSession();
  if (!session) return null;
  return fetchQuotaSnapshot(session.accessToken);
}
