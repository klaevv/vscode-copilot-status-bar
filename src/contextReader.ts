import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  parseAgentSessionCwd,
  parseAgentSessionLog,
  parseChatSessionLog,
  parseClaudeSessionCwd,
  parseClaudeSessionLog,
  parseCodexSessionCwd,
  parseCodexSessionLog,
} from "./contextParser";
import { ContextUsage } from "./types";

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

// What a log says about which folder it belongs to: its working directory,
// false if it is not an eligible session, or null if that is not yet known.
type Classify = (log: string) => string | false | null;

type ClassificationCache = Map<string, { version: string; cwd: string | false | null }>;

type ReadText = (uri: vscode.Uri) => Promise<string>;

// Changes whenever the file is written.
function versionOf({ stat }: SessionLog): string {
  return `${stat.mtime}:${stat.size}`;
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

// Chat session logs sit beside this extension's storage directory.
async function chatSessions(context: vscode.ExtensionContext): Promise<SessionLog[]> {
  const directory = context.storageUri
    ? vscode.Uri.joinPath(context.storageUri, "..", "chatSessions")
    : vscode.Uri.joinPath(context.globalStorageUri, "..", "emptyWindowChatSessions");
  const names = (await listDirectory(directory)).map(([name]) => name).filter((name) => name.endsWith(".jsonl"));
  return byNewest(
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
    .filter((log): log is SessionLog => !!log)
    .sort((a, b) => b.stat.mtime - a.stat.mtime);
}

// The newest few logs started in one of `folders`. A log's working directory is
// cached; the folders are compared on every call because they can change.
async function recentMatching(
  logs: SessionLog[],
  folders: Set<string>,
  cache: ClassificationCache,
  classify: Classify,
  readText: ReadText,
): Promise<SessionLog[]> {
  const found: SessionLog[] = [];
  for (const log of logs) {
    if (found.length === SESSIONS_PER_SOURCE) break;
    let known = cache.get(log.uri.fsPath);
    // An unclassified log is only worth reading again once it has changed.
    if (!known || (known.cwd === null && known.version !== versionOf(log))) {
      try {
        known = { version: versionOf(log), cwd: classify(await readText(log.uri)) };
      } catch {
        continue;
      }
      cache.set(log.uri.fsPath, known);
    }
    if (typeof known.cwd === "string" && folders.has(path.resolve(known.cwd))) found.push(log);
  }
  return found;
}

// Copilot agent sessions live in one directory for all windows, so they are
// matched to this window by the folder they were started in.
async function copilotAgentSessions(cache: ClassificationCache, readText: ReadText): Promise<SessionLog[]> {
  const folders = new Set(workspacePaths());
  if (folders.size === 0) return [];

  const directory = vscode.Uri.file(path.join(os.homedir(), ".copilot", "session-state"));
  const logs = await Promise.all(
    (await listDirectory(directory)).map(([name]) =>
      statLog(vscode.Uri.joinPath(directory, name, "events.jsonl"), parseAgentSessionLog),
    ),
  );
  return recentMatching(byNewest(logs), folders, cache, parseAgentSessionCwd, readText);
}

// Claude sessions are grouped into one directory per working directory. Different
// paths can share a directory name, so each log's own working directory decides.
async function claudeAgentSessions(cache: ClassificationCache, readText: ReadText): Promise<SessionLog[]> {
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
  return recentMatching(byNewest(logs), new Set(workspacePaths()), cache, parseClaudeSessionCwd, readText);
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
async function codexAgentSessions(cache: ClassificationCache, readText: ReadText): Promise<SessionLog[]> {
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
  return recentMatching(byNewest(logs), folders, cache, parseCodexSessionCwd, readText);
}

// Reads the latest model call among this window's recent chat and agent
// sessions. Log contents are never logged, stored, or sent anywhere.
export function createContextReader(context: vscode.ExtensionContext) {
  const copilotCache: ClassificationCache = new Map();
  const claudeCache: ClassificationCache = new Map();
  const codexCache: ClassificationCache = new Map();
  let parsed = new Map<string, ContextUsage | null>();

  // `isActive` turns false once the user disables the feature; no log is opened after that.
  return async function readContextUsage(isActive: () => boolean): Promise<ContextUsage | null> {
    const readText: ReadText = async (uri) => {
      if (!isActive()) throw new Error("context usage was turned off");
      return new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
    };
    try {
      const sessions = [
        ...(await chatSessions(context)).slice(0, SESSIONS_PER_SOURCE),
        ...(await copilotAgentSessions(copilotCache, readText)),
        ...(await claudeAgentSessions(claudeCache, readText)),
        ...(await codexAgentSessions(codexCache, readText)),
      ];
      const next = new Map<string, ContextUsage | null>();
      let latest: ContextUsage | null = null;
      let latestAt = -Infinity;
      for (const log of sessions) {
        const key = `${log.uri.toString()}:${versionOf(log)}`;
        let usage = parsed.get(key);
        if (usage === undefined) {
          try {
            usage = log.parse(await readText(log.uri));
          } catch {
            continue; // one bad log must not hide the others
          }
        }
        next.set(key, usage);
        const at = usage?.at ?? log.stat.mtime;
        if (usage && at > latestAt) {
          latest = usage;
          latestAt = at;
        }
      }
      parsed = next;
      return isActive() ? latest : null;
    } catch {
      return null;
    }
  };
}
