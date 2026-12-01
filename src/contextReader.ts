import { constants } from "node:fs";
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
// A log is read in pieces of this size, so a large one is never held whole.
const READ_CHUNK_BYTES = 4 * 1024 * 1024;
// A single line longer than this makes the log unreadable.
const MAX_LINE_BYTES = 64 * 1024 * 1024;
// A log larger than this is not read at all.
const MAX_LOG_BYTES = 512 * 1024 * 1024;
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
    if (!stat.isFile()) throw new Error("Not a regular session file");
    return { mtime: stat.mtimeMs, size: stat.size };
  },
  read: async (file, start, length) => {
    const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      if (!(await handle.stat()).isFile()) throw new Error("Not a regular session file");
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

type ListDirectory = (directory: string) => Promise<string[]>;

interface Source {
  // The session directory. It is resolved through symlinks once per poll, and no
  // log may resolve outside it.
  root?: string;
  // Candidate log files; on a partial scan, a source may list only its newest.
  list(root: string, list: ListDirectory, fullScan: boolean): Promise<string[]>;
  // What a log's first lines say about where it was started; omitted for a
  // source whose logs all belong to this window.
  classify?: (prefix: string) => string | false | null;
  createParser: () => UsageParser;
}

interface Entry extends KnownLog {
  size?: number;
  // Consecutive failed stats, and the poll before which the log is not stat'ed again.
  failures?: number;
  retryAt?: number;
  // The file version the classification was made from.
  classifiedAt?: string;
}

// Where reading a log's usage left off.
interface Tail {
  version: string;
  usage: ContextUsage | null;
  resume?: { parser: UsageParser; offset: number; edge: Buffer };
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
  const realKey = async (folder: string) =>
    folderKey(await files.realpath(folder).catch(() => folder), IGNORE_CASE);

  async function scopedPath(root: string, file: string): Promise<string> {
    const resolved = await files.realpath(file);
    const relative = path.relative(root, resolved);
    if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) {
      throw new Error("Path outside the session directory");
    }
    return resolved;
  }

  const jsonLogs = async (directory: string, list: ListDirectory) =>
    (await list(directory)).filter((name) => name.endsWith(".jsonl")).map((name) => path.join(directory, name));

  // Chat session logs sit beside this extension's storage directory.
  const storage = context.storageUri ?? context.globalStorageUri;
  const storageParent = path.dirname(storage.fsPath);
  const home = os.homedir();
  const chat: Source = {
    root: storage.scheme === "file"
      ? path.join(storageParent, context.storageUri ? "chatSessions" : "emptyWindowChatSessions")
      : undefined,
    list: jsonLogs,
    createParser: createChatSessionParser,
  };

  // Copilot agent sessions live in one directory for all windows, so they are
  // matched to this window by the folder they were started in.
  const copilot: Source = {
    root: path.join(home, ".copilot", "session-state"),
    list: async (root, list) => (await list(root)).map((name) => path.join(root, name, "events.jsonl")),
    classify: parseAgentSessionCwd,
    createParser: createAgentSessionParser,
  };

  // Claude sessions are grouped into one directory per working directory. Different
  // paths can share a directory name, so each log's own working directory decides.
  const claude: Source = {
    root: path.join(home, ".claude", "projects"),
    list: async (root, list) => {
      const spellings = new Set<string>();
      for (const folder of workspacePaths()) {
        spellings.add(folder);
        spellings.add(await files.realpath(folder).catch(() => folder));
      }
      const directories = [...spellings].map((folder) =>
        path.join(root, folder.replace(/[^a-zA-Z0-9]/g, "-")),
      );
      const names = await Promise.all(directories.map((directory) => jsonLogs(directory, list)));
      return [...new Set(names.flat())];
    },
    classify: parseClaudeSessionCwd,
    createParser: createClaudeSessionParser,
  };

  // Codex sessions are filed as sessions/year/month/day for all folders. Sessions
  // are filed by start date, so between full scans only the newest days are listed.
  const subdirectories = async (directory: string, list: ListDirectory) =>
    (await list(directory))
      .filter((name) => /^\d+$/.test(name))
      .sort()
      .reverse()
      .map((name) => path.join(directory, name));
  const codex: Source = {
    root: path.join(home, ".codex", "sessions"),
    list: async (root, list, fullScan) => {
      const wanted = fullScan ? CODEX_DAYS : 2;
      const days: string[] = [];
      for (const year of await subdirectories(root, list)) {
        for (const month of await subdirectories(year, list)) {
          if (days.length < wanted) days.push(...(await subdirectories(month, list)));
        }
      }
      const names = await Promise.all(days.slice(0, wanted).map((day) => jsonLogs(day, list)));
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
  async function readBytes(root: string, file: string, start: number, length: number, guard: () => void): Promise<Buffer> {
    guard();
    const resolved = await scopedPath(root, file);
    guard();
    return files.read(resolved, start, length);
  }

  async function classify(
    root: string,
    file: string,
    entry: Entry,
    classifier: NonNullable<Source["classify"]>,
    guard: () => void,
  ): Promise<LogFolder> {
    for (const limit of PREFIX_BYTES) {
      const bytes = await readBytes(root, file, 0, Math.min(limit, entry.size ?? limit), guard);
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
    root: string,
    folders: ReadonlySet<string>,
    fullScan: boolean,
    poll: number,
    guard: () => void,
  ): Promise<string[]> {
    const list: ListDirectory = async (directory) => {
      try {
        return await files.list(await scopedPath(root, directory));
      } catch {
        return [];
      }
    };
    const listed = await source.list(root, list, fullScan);
    if (fullScan) {
      const present = new Set(listed);
      for (const file of entries.keys()) if (!present.has(file)) entries.delete(file);
    }
    for (const file of listed) {
      if (!entries.has(file)) entries.set(file, { file, folder: source.classify ? undefined : true });
    }

    // A log that could not be stat'ed is skipped for a while, so the same
    // failure is not repeated every poll.
    const due = [...entries.values()].filter((entry) => (entry.retryAt ?? 0) <= poll);
    const toStat = logsToStat(due, folders, fullScan, HOT_LOGS);
    await Promise.all(
      [...toStat].map(async (file) => {
        const entry = entries.get(file) as Entry;
        try {
          Object.assign(entry, await files.stat(await scopedPath(root, file)));
          delete entry.failures;
          delete entry.retryAt;
        } catch {
          // Removed, a session without a log yet, or not an allowed file. The
          // wait doubles with each failure, up to the interval between full scans.
          const failures = (entry.failures ?? 0) + 1;
          entries.set(file, {
            file,
            folder: source.classify ? undefined : true,
            failures,
            retryAt: poll + Math.min(2 ** (failures - 1), FULL_SCAN_POLLS),
          });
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
          entry.folder = await classify(root, file, entry, source.classify, guard);
        } catch (error) {
          if (error instanceof Inactive) throw error;
          entry.folder = null;
        }
        entry.classifiedAt = version;
      }
    }
    return recentLogs([...entries.values()], folders);
  }

  // Reads only what was appended since the last poll; a log that shrank or whose
  // bytes before the read position changed is read again from the start. Bytes are
  // read and parsed a chunk at a time, cut at line ends.
  async function readUsage(
    root: string,
    file: string,
    stat: { mtime: number; size: number },
    createParser: () => UsageParser,
    guard: () => void,
  ): Promise<Tail> {
    const version = versionOf(stat);
    const previous = tails.get(file);
    if (previous?.version === version) return previous;

    let usage: ContextUsage | null = null;
    let resume: NonNullable<Tail["resume"]> = { parser: createParser(), offset: 0, edge: Buffer.alloc(0) };
    try {
      if (stat.size > MAX_LOG_BYTES) throw new Error("Session log too large");
      if (previous?.resume && stat.size >= previous.resume.offset) {
        const { edge, offset } = previous.resume;
        const current = await readBytes(root, file, offset - edge.length, edge.length, guard);
        if (current.equals(edge)) {
          usage = previous.usage;
          resume = { ...previous.resume };
        }
      }
      let limit = READ_CHUNK_BYTES;
      while (resume.offset < stat.size) {
        const wanted = Math.min(limit, stat.size - resume.offset);
        const bytes = await readBytes(root, file, resume.offset, wanted, guard);
        const complete = bytes.lastIndexOf(NEWLINE) + 1;
        if (complete === 0) {
          // The rest is a line still being written, or one longer than the chunk.
          if (bytes.length < wanted || wanted === stat.size - resume.offset) break;
          if (limit >= MAX_LINE_BYTES) throw new Error("Session log line too long");
          limit = Math.min(2 * limit, MAX_LINE_BYTES);
          continue;
        }
        limit = READ_CHUNK_BYTES;
        usage = resume.parser.feed(bytes.subarray(0, complete).toString("utf8"));
        const newEdge = bytes.subarray(Math.max(0, complete - EDGE_BYTES), complete);
        const oldEdge = resume.edge.subarray(Math.max(0, resume.edge.length + newEdge.length - EDGE_BYTES));
        resume.edge = Buffer.concat([oldEdge, newEdge]);
        resume.offset += complete;
        if (bytes.length < wanted) break; // the log shrank since it was stat'ed
      }
    } catch (error) {
      if (error instanceof Inactive) throw error;
      // Remembered for this version so a bad log is not read again until it changes.
      return { version, usage: null };
    }
    return { version, usage, resume };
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
      const poll = polls++;
      const fullScan = poll % FULL_SCAN_POLLS === 0 || folderList !== lastFolders;
      lastFolders = folderList;

      const results: { usage: ContextUsage | null; mtime: number }[] = [];
      const nextTails = new Map<string, Tail>();
      for (const state of sources) {
        if (!state.source.root) continue;
        // A session directory reached through a symlink (e.g. a dotfile manager's
        // ~/.claude) is followed; symlinks below it still may not lead outside.
        const root = await files.realpath(state.source.root).catch(() => undefined);
        if (!root) continue;
        const candidates = await refresh(state, root, folders, fullScan, poll, guard);
        let withUsage = 0;
        for (const [index, file] of candidates.entries()) {
          const stat = state.entries.get(file) as { mtime: number; size: number };
          const tail = await readUsage(root, file, stat, state.source.createParser, guard);
          // Older candidates only need their usage and file version between scans.
          const { usage, version } = tail;
          nextTails.set(file, index < SESSIONS_PER_SOURCE ? tail : { version, usage });
          if (!usage) continue;
          results.push({ usage, mtime: stat.mtime });
          if (++withUsage === SESSIONS_PER_SOURCE) break;
        }
      }
      tails = nextTails;
      return isActive() ? latestUsage(results) : null;
    } catch {
      return null;
    }
  };
}
