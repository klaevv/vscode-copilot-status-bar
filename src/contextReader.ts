import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  isClaudeAgentLog,
  parseAgentSessionCwd,
  parseAgentSessionLog,
  parseChatSessionLog,
  parseClaudeSessionLog,
  parseCodexSessionCwd,
  parseCodexSessionLog,
} from "./contextParser";
import { ContextUsage } from "./types";

const MAX_LOG_BYTES = 20 * 1024 * 1024;
// A session can be written again without a new model call (e.g. on shutdown),
// so a few recent ones are compared by when their latest call happened.
const SESSIONS_PER_SOURCE = 3;
// Codex files sessions by start date; older days are not scanned.
const CODEX_DAYS = 30;

interface SessionLog {
  uri: vscode.Uri;
  stat: vscode.FileStat;
  parse: (log: string) => ContextUsage | null;
}

async function readText(uri: vscode.Uri): Promise<string> {
  return new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
}

async function listDirectory(directory: vscode.Uri): Promise<[string, vscode.FileType][]> {
  try {
    return await vscode.workspace.fs.readDirectory(directory);
  } catch {
    return []; // not created yet
  }
}

async function statLog(uri: vscode.Uri, parse: SessionLog["parse"]): Promise<SessionLog | undefined> {
  try {
    return { uri, stat: await vscode.workspace.fs.stat(uri), parse };
  } catch {
    return undefined;
  }
}

function newest(logs: (SessionLog | undefined)[]): SessionLog | undefined {
  return logs.reduce((a, b) => (b && (!a || b.stat.mtime > a.stat.mtime) ? b : a), undefined);
}

// Chat session logs sit beside this extension's storage directory.
async function latestChatSession(context: vscode.ExtensionContext): Promise<SessionLog | undefined> {
  const directory = context.storageUri
    ? vscode.Uri.joinPath(context.storageUri, "..", "chatSessions")
    : vscode.Uri.joinPath(context.globalStorageUri, "..", "emptyWindowChatSessions");
  const names = (await listDirectory(directory)).map(([name]) => name).filter((name) => name.endsWith(".jsonl"));
  return newest(
    await Promise.all(names.map((name) => statLog(vscode.Uri.joinPath(directory, name), parseChatSessionLog))),
  );
}

function workspacePaths(): string[] {
  return (vscode.workspace.workspaceFolders ?? [])
    .filter((folder) => folder.uri.scheme === "file")
    .map((folder) => path.resolve(folder.uri.fsPath));
}

function byNewest(logs: (SessionLog | undefined)[]): SessionLog[] {
  return logs
    .filter((log): log is SessionLog => !!log && log.stat.size <= MAX_LOG_BYTES)
    .sort((a, b) => b.stat.mtime - a.stat.mtime);
}

// The newest few logs that `matches` accepts. A null answer means the log
// cannot be classified yet; other answers do not change and are cached.
async function recentMatching(
  logs: SessionLog[],
  cache: Map<string, boolean>,
  matches: (log: string) => boolean | null,
): Promise<SessionLog[]> {
  const found: SessionLog[] = [];
  for (const log of logs) {
    if (found.length === SESSIONS_PER_SOURCE) break;
    let match = cache.get(log.uri.fsPath);
    if (match === undefined) {
      const answer = matches(await readText(log.uri));
      if (answer === null) continue;
      match = answer;
      cache.set(log.uri.fsPath, match);
    }
    if (match) found.push(log);
  }
  return found;
}

// Copilot agent sessions live in one directory for all windows, so they are
// matched to this window by the folder they were started in.
async function copilotAgentSessions(cache: Map<string, boolean>): Promise<SessionLog[]> {
  const folders = new Set(workspacePaths());
  if (folders.size === 0) return [];

  const directory = vscode.Uri.file(path.join(os.homedir(), ".copilot", "session-state"));
  const logs = await Promise.all(
    (await listDirectory(directory)).map(([name]) =>
      statLog(vscode.Uri.joinPath(directory, name, "events.jsonl"), parseAgentSessionLog),
    ),
  );
  return recentMatching(byNewest(logs), cache, (log) => {
    const cwd = parseAgentSessionCwd(log);
    return cwd === null ? null : folders.has(path.resolve(cwd));
  });
}

// Claude sessions are grouped into one directory per working directory.
async function claudeAgentSessions(cache: Map<string, boolean>): Promise<SessionLog[]> {
  const logs: (SessionLog | undefined)[] = [];
  for (const folder of workspacePaths()) {
    const directory = vscode.Uri.file(
      path.join(os.homedir(), ".claude", "projects", folder.replace(/[^a-zA-Z0-9]/g, "-")),
    );
    for (const [name] of await listDirectory(directory)) {
      if (!name.endsWith(".jsonl")) continue;
      logs.push(await statLog(vscode.Uri.joinPath(directory, name), parseClaudeSessionLog));
    }
  }
  return recentMatching(byNewest(logs), cache, isClaudeAgentLog);
}

// Subdirectory names, latest first.
async function subdirectories(directory: vscode.Uri): Promise<vscode.Uri[]> {
  return (await listDirectory(directory))
    .map(([name]) => name)
    .filter((name) => /^\d+$/.test(name))
    .sort()
    .reverse()
    .map((name) => vscode.Uri.joinPath(directory, name));
}

// Codex sessions are filed as sessions/year/month/day for all folders.
async function codexAgentSessions(cache: Map<string, boolean>): Promise<SessionLog[]> {
  const folders = new Set(workspacePaths());
  if (folders.size === 0) return [];

  const days: vscode.Uri[] = [];
  for (const year of await subdirectories(vscode.Uri.file(path.join(os.homedir(), ".codex", "sessions")))) {
    for (const month of await subdirectories(year)) {
      if (days.length < CODEX_DAYS) days.push(...(await subdirectories(month)));
    }
  }
  const logs: (SessionLog | undefined)[] = [];
  for (const day of days.slice(0, CODEX_DAYS)) {
    for (const [name] of await listDirectory(day)) {
      if (!name.endsWith(".jsonl")) continue;
      logs.push(await statLog(vscode.Uri.joinPath(day, name), parseCodexSessionLog));
    }
  }
  return recentMatching(byNewest(logs), cache, (log) => {
    const cwd = parseCodexSessionCwd(log);
    return typeof cwd === "string" ? folders.has(path.resolve(cwd)) : cwd;
  });
}

// Reads the latest model call among this window's recent chat and agent
// sessions. Log contents are never logged, stored, or sent anywhere.
export function createContextReader(context: vscode.ExtensionContext) {
  const copilotMatches = new Map<string, boolean>();
  const claudeMatches = new Map<string, boolean>();
  const codexMatches = new Map<string, boolean>();
  let parsed = new Map<string, ContextUsage | null>();

  return async function readContextUsage(): Promise<ContextUsage | null> {
    try {
      const sessions = [
        ...byNewest([await latestChatSession(context)]),
        ...(await copilotAgentSessions(copilotMatches)),
        ...(await claudeAgentSessions(claudeMatches)),
        ...(await codexAgentSessions(codexMatches)),
      ];
      const next = new Map<string, ContextUsage | null>();
      let latest: ContextUsage | null = null;
      let latestAt = -Infinity;
      for (const { uri, stat, parse } of sessions) {
        const key = `${uri.toString()}:${stat.mtime}:${stat.size}`;
        const cached = parsed.get(key);
        const usage = cached !== undefined ? cached : parse(await readText(uri));
        next.set(key, usage);
        const at = usage?.at ?? stat.mtime;
        if (usage && at > latestAt) {
          latest = usage;
          latestAt = at;
        }
      }
      parsed = next;
      return latest;
    } catch {
      return null; // a file changed underneath us
    }
  };
}
