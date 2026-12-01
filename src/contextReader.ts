import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  createAgentSessionParser,
  createChatSessionParser,
  createClaudeSessionParser,
  createCodexSessionParser,
  parseAgentSessionCwd,
  parseClaudeSessionCwd,
  parseCodexSessionCwd,
  UsageParser,
} from "./contextParser";
import { folderKey, KnownLog, latestUsage, LogFolder, logsToStat, recentLogs } from "./contextSelection";
import { ContextUsage } from "./types";

// A session can be written again without a new model call (e.g. on shutdown),
// so a few recent ones are compared by when their latest call happened.
const SESSIONS_PER_SOURCE = 3;
// Between full scans, only this many of a window's most recent logs are checked.
const HOT_LOGS = 2 * SESSIONS_PER_SOURCE;
// Every this many polls, every log of this window is checked and Codex's older
// days are listed again.
const FULL_SCAN_POLLS = 12;
// Codex files sessions by start date; older days are not scanned.
const CODEX_DAYS = 30;
// Classification needs the first lines only; a longer prefix is tried once if
// the short one does not settle it.
const PREFIX_BYTES = [16 * 1024, 1024 * 1024];
// Bytes kept from before the read position to notice a log rewritten in place.
const EDGE_BYTES = 64;
const NEWLINE = 0x0a;
const IGNORE_CASE = process.platform === "darwin" || process.platform === "win32";

// The few file operations the reader needs; tests pass their own.
export interface LogFiles {
  list(directory: string): Promise<string[]>;
  stat(file: string): Promise<{ mtime: number; size: number }>;
  read(file: string, start: number, length: number): Promise<Buffer>;
  realpath(file: string): Promise<string>;
}

const nodeFiles: LogFiles = {
  list: (directory) => fs.readdir(directory),
  stat: async (file) => {
    const stat = await fs.stat(file);
    return { mtime: stat.mtimeMs, size: stat.size };
  },
  read: async (file, start, length) => {
    const handle = await fs.open(file, "r");
    try {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, start);
      return buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  },
  realpath: (file) => fs.realpath(file),
};

// Thrown to stop a poll as soon as the feature is turned off.
class Inactive extends Error {}

interface Source {
  // Candidate log files; on a partial scan, a source may list only its newest.
  list(fullScan: boolean): Promise<string[]>;
  // What a log's first lines say about where it was started; omitted for a
  // source whose logs all belong to this window.
  classify?: (prefix: string) => string | false | null;
  createParser: () => UsageParser;
}

interface Entry extends KnownLog {
  size?: number;
  // The file version the classification was made from.
  classifiedAt?: string;
}

// Where reading a log's usage left off.
interface Tail {
  version: string;
  usage: ContextUsage | null;
  parser?: UsageParser;
  offset: number;
  edge: Buffer;
}

// Changes whenever the file is written.
function versionOf(stat: { mtime: number; size: number }): string {
  return `${stat.mtime}:${stat.size}`;
}

function workspacePaths(): string[] {
  return (vscode.workspace.workspaceFolders ?? [])
    .filter((folder) => folder.uri.scheme === "file")
    .map((folder) => folder.uri.fsPath);
}

export function createContextReader(context: vscode.ExtensionContext, files: LogFiles = nodeFiles) {
  const list = async (directory: string) => {
    try {
      return await files.list(directory);
    } catch {
      return []; // not created yet
    }
  };
  const realKey = async (folder: string) =>
    folderKey(await files.realpath(folder).catch(() => folder), IGNORE_CASE);

  // Chat session logs sit beside this extension's storage directory.
  const chat: Source = {
    list: async () => {
      const storage = context.storageUri ?? context.globalStorageUri;
      if (storage.scheme !== "file") return [];
      const directory = path.join(storage.fsPath, "..", context.storageUri ? "chatSessions" : "emptyWindowChatSessions");
      return (await list(directory)).filter((name) => name.endsWith(".jsonl")).map((name) => path.join(directory, name));
    },
    createParser: createChatSessionParser,
  };

  // Copilot agent sessions live in one directory for all windows, so they are
  // matched to this window by the folder they were started in.
  const copilot: Source = {
    list: async () => {
      const directory = path.join(os.homedir(), ".copilot", "session-state");
      return (await list(directory)).map((name) => path.join(directory, name, "events.jsonl"));
    },
    classify: parseAgentSessionCwd,
    createParser: createAgentSessionParser,
  };

  // Claude sessions are grouped into one directory per working directory. Different
  // paths can share a directory name, so each log's own working directory decides.
  const claude: Source = {
    list: async () => {
      const spellings = new Set<string>();
      for (const folder of workspacePaths()) {
        spellings.add(folder);
        spellings.add(await files.realpath(folder).catch(() => folder));
      }
      const directories = [...spellings].map((folder) =>
        path.join(os.homedir(), ".claude", "projects", folder.replace(/[^a-zA-Z0-9]/g, "-")),
      );
      const names = await Promise.all(
        directories.map(async (directory) =>
          (await list(directory)).filter((name) => name.endsWith(".jsonl")).map((name) => path.join(directory, name)),
        ),
      );
      return [...new Set(names.flat())];
    },
    classify: parseClaudeSessionCwd,
    createParser: createClaudeSessionParser,
  };

  // Codex sessions are filed as sessions/year/month/day for all folders. Sessions
  // are filed by start date, so between full scans only the newest days are listed.
  const subdirectories = async (directory: string) =>
    (await list(directory))
      .filter((name) => /^\d+$/.test(name))
      .sort()
      .reverse()
      .map((name) => path.join(directory, name));
  const codex: Source = {
    list: async (fullScan) => {
      const wanted = fullScan ? CODEX_DAYS : 2;
      const days: string[] = [];
      for (const year of await subdirectories(path.join(os.homedir(), ".codex", "sessions"))) {
        for (const month of await subdirectories(year)) {
          if (days.length < wanted) days.push(...(await subdirectories(month)));
        }
      }
      const names = await Promise.all(
        days.slice(0, wanted).map(async (day) =>
          (await list(day)).filter((name) => name.endsWith(".jsonl")).map((name) => path.join(day, name)),
        ),
      );
      return names.flat();
    },
    classify: parseCodexSessionCwd,
    createParser: createCodexSessionParser,
  };

  const sources = [chat, copilot, claude, codex].map((source) => ({ source, entries: new Map<string, Entry>() }));
  let tails = new Map<string, Tail>();
  let polls = 0;
  let lastFolders = "";

  // Every read goes through here, so none starts once the feature is off.
  async function readBytes(file: string, start: number, length: number, guard: () => void): Promise<Buffer> {
    guard();
    return files.read(file, start, length);
  }

  async function classify(
    file: string,
    entry: Entry,
    classifier: NonNullable<Source["classify"]>,
    guard: () => void,
  ): Promise<LogFolder> {
    for (const limit of PREFIX_BYTES) {
      const bytes = await readBytes(file, 0, Math.min(limit, entry.size ?? limit), guard);
      const complete = bytes.length < limit ? bytes.length : bytes.lastIndexOf(NEWLINE) + 1;
      const cwd = classifier(bytes.subarray(0, complete).toString("utf8"));
      if (cwd === false) return false;
      if (cwd !== null) return realKey(cwd);
      if (bytes.length < limit) break; // the whole log was read
    }
    return null;
  }

  // Brings a log's known file sizes, times, and folders up to date.
  async function refresh(
    { source, entries }: (typeof sources)[number],
    folders: ReadonlySet<string>,
    fullScan: boolean,
    guard: () => void,
  ): Promise<string[]> {
    const listed = await source.list(fullScan);
    if (fullScan) {
      const present = new Set(listed);
      for (const file of entries.keys()) if (!present.has(file)) entries.delete(file);
    }
    for (const file of listed) {
      if (!entries.has(file)) entries.set(file, { file, folder: source.classify ? undefined : true });
    }

    const toStat = logsToStat([...entries.values()], folders, fullScan, HOT_LOGS);
    await Promise.all(
      [...toStat].map(async (file) => {
        const entry = entries.get(file) as Entry;
        try {
          Object.assign(entry, await files.stat(file));
        } catch {
          entries.delete(file); // removed, or a session without a log yet
        }
      }),
    );

    if (source.classify) {
      for (const file of toStat) {
        const entry = entries.get(file);
        if (!entry || entry.mtime === undefined) continue;
        const version = versionOf(entry as { mtime: number; size: number });
        // A log the prefix could not settle is only worth reading again once it has changed.
        if (entry.folder !== undefined && (entry.folder !== null || entry.classifiedAt === version)) continue;
        try {
          entry.folder = await classify(file, entry, source.classify, guard);
        } catch (error) {
          if (error instanceof Inactive) throw error;
          entry.folder = null;
        }
        entry.classifiedAt = version;
      }
    }
    return recentLogs([...entries.values()], folders, SESSIONS_PER_SOURCE);
  }

  // Reads only what was appended since the last poll; a log that shrank or whose
  // bytes before the read position changed is read again from the start.
  async function readUsage(
    file: string,
    stat: { mtime: number; size: number },
    createParser: () => UsageParser,
    guard: () => void,
  ): Promise<ContextUsage | null> {
    const version = versionOf(stat);
    const previous = tails.get(file);
    if (previous?.version === version) return previous.usage;

    let tail: Tail = { version, usage: null, parser: createParser(), offset: 0, edge: Buffer.alloc(0) };
    try {
      if (previous?.parser && stat.size >= previous.offset) {
        const edgeStart = previous.offset - previous.edge.length;
        const edge = await readBytes(file, edgeStart, previous.edge.length, guard);
        if (edge.equals(previous.edge)) tail = { ...previous, version };
      }
      const bytes = await readBytes(file, tail.offset, stat.size - tail.offset, guard);
      const complete = bytes.lastIndexOf(NEWLINE) + 1;
      if (complete > 0) {
        tail.usage = (tail.parser as UsageParser).feed(bytes.subarray(0, complete).toString("utf8"));
        tail.edge = Buffer.concat([tail.edge, bytes.subarray(0, complete)]).subarray(-EDGE_BYTES);
        tail.offset += complete;
      }
    } catch (error) {
      if (error instanceof Inactive) throw error;
      // Remembered for this version so a bad log is not read again until it changes.
      tail = { version, usage: null, offset: 0, edge: Buffer.alloc(0) };
    }
    tails.set(file, tail);
    return tail.usage;
  }

  // Reads the latest model call among this window's recent chat and agent
  // sessions. Log contents are never logged, stored, or sent anywhere.
  // `isActive` turns false once the user disables the feature; no log is opened after that.
  return async function readContextUsage(isActive: () => boolean): Promise<ContextUsage | null> {
    const guard = () => {
      if (!isActive()) throw new Inactive();
    };
    try {
      const folders = new Set(await Promise.all(workspacePaths().map(realKey)));
      const folderList = [...folders].sort().join("\n");
      const fullScan = polls++ % FULL_SCAN_POLLS === 0 || folderList !== lastFolders;
      lastFolders = folderList;

      const results: { usage: ContextUsage | null; mtime: number }[] = [];
      const nextTails = new Map<string, Tail>();
      for (const state of sources) {
        for (const file of await refresh(state, folders, fullScan, guard)) {
          const stat = state.entries.get(file) as { mtime: number; size: number };
          results.push({ usage: await readUsage(file, stat, state.source.createParser, guard), mtime: stat.mtime });
          nextTails.set(file, tails.get(file) as Tail);
        }
      }
      // Only the logs in use keep their parsed state.
      tails = nextTails;
      return isActive() ? latestUsage(results) : null;
    } catch {
      return null;
    }
  };
}
