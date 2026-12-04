import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { contextSources, Source } from "./contextSources";
import {
  KnownLog,
  latestUsage,
  localFolderKey,
  logsToStat,
  NOT_A_SESSION,
  NOT_CLASSIFIED_YET,
  recentLogs,
  sameFolder,
  THIS_WINDOW,
} from "./contextSelection";
import { LogFiles, nodeFiles, openSessionRoot, SessionRoot, UnverifiedLog } from "./logFiles";
import {
  ChangedLog,
  classifyPrefix,
  feedLog,
  LogStat,
  needsClassifying,
  OverBudget,
  ReadBytes,
  readRewriteCheck,
  Resume,
} from "./sessionLog";
import { ContextPoll, ContextUsage } from "./types";

const SESSIONS_PER_SOURCE = 3;
const RECENT_LOGS_BETWEEN_FULL_SCANS = 2 * SESSIONS_PER_SOURCE;
const POLLS_PER_FULL_SCAN = 12;
const MAX_RETRY_BACKOFF_POLLS = POLLS_PER_FULL_SCAN;
const STAT_CONCURRENCY = 8;
// Above the longest line any source accepts (a 32 MiB chat line), so every line fits in one poll.
const READ_BUDGET_BYTES_PER_POLL = 64 * 1024 * 1024;

class PollSuperseded extends Error {}

interface Entry extends KnownLog {
  stat?: LogStat;
  failures?: number;
  retryAt?: number;
  classifiedAt?: LogStat;
}

interface Tail {
  stat: LogStat;
  usage: ContextUsage | null;
  resume?: Resume;
  stoppedAtBudget?: boolean;
}

interface SourceState {
  source: Source;
  entries: Map<string, Entry>;
}

function workspacePaths(): string[] {
  return (vscode.workspace.workspaceFolders ?? [])
    .filter((folder) => folder.uri.scheme === "file")
    .map((folder) => folder.uri.fsPath);
}

async function forEachLimited<T>(items: T[], limit: number, action: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await action(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

export function createContextReader(
  context: vscode.ExtensionContext,
  files: LogFiles = nodeFiles,
  readBudgetBytes = READ_BUDGET_BYTES_PER_POLL,
) {
  async function localWorkspaceFolders(guard: () => void): Promise<{ paths: Set<string>; keys: Set<string> }> {
    const paths = new Set<string>();
    const keys = new Set<string>();
    for (const folder of workspacePaths()) {
      const key = localFolderKey(folder);
      if (key === undefined) continue;
      guard();
      paths.add(folder);
      keys.add(key);
      const canonical = await files.realpath(folder).catch(() => undefined);
      if (canonical) {
        const canonicalKey = localFolderKey(canonical);
        if (canonicalKey !== undefined) {
          paths.add(canonical);
          keys.add(canonicalKey);
        }
      }
    }
    return { paths, keys };
  }

  const storage = context.storageUri ?? context.globalStorageUri;
  // The desktop extension host also exposes local profile storage as vscode-userdata.
  const isLocalStorage = storage.scheme === "file" ||
    (storage.scheme === "vscode-userdata" && storage.authority === "" && path.isAbsolute(storage.fsPath));
  const windowSessionRoot = isLocalStorage
    ? path.join(path.dirname(storage.fsPath), context.storageUri ? "chatSessions" : "emptyWindowChatSessions")
    : undefined;
  const sources: SourceState[] = contextSources(os.homedir(), windowSessionRoot)
    .map((source) => ({ source, entries: new Map<string, Entry>() }));
  let tails = new Map<string, Tail>();
  let polls = 0;
  let lastFolders = "";
  let budget = readBudgetBytes;

  function metered(read: ReadBytes): ReadBytes {
    return async (start, length) => {
      if (budget <= 0) throw new OverBudget();
      const bytes = await read(start, length);
      budget -= bytes.length;
      return bytes;
    };
  }

  function invalidate(entry: Entry, source: Source): void {
    tails.delete(entry.file);
    delete entry.stat;
    delete entry.mtime;
    delete entry.classifiedAt;
    if (source.classify) delete entry.folder;
  }

  function deferLog(entry: Entry, source: Source, poll: number): void {
    invalidate(entry, source);
    const failures = (entry.failures ?? 0) + 1;
    entry.failures = failures;
    entry.retryAt = poll + Math.min(2 ** (failures - 1), MAX_RETRY_BACKOFF_POLLS);
  }

  // Brings a source's known file sizes, times, and folders up to date. Reports
  // whether a log changed under a read, so the poll may have missed a session.
  async function updateKnownLogs(
    { source, entries }: SourceState,
    root: SessionRoot,
    folders: ReadonlySet<string>,
    workspaceFolders: ReadonlySet<string>,
    fullScan: boolean,
    poll: number,
    guard: () => void,
  ): Promise<{ candidates: string[]; changed: boolean }> {
    const listed = await source.list(root.path, root.list, fullScan, workspaceFolders);
    if (fullScan) {
      const present = new Set(listed);
      for (const file of entries.keys()) {
        if (present.has(file)) continue;
        entries.delete(file);
        tails.delete(file);
      }
    }
    for (const file of listed) {
      if (!entries.has(file)) entries.set(file, { file, folder: source.classify ? undefined : THIS_WINDOW });
    }

    const due = [...entries.values()].filter((entry) => (entry.retryAt ?? 0) <= poll);
    const toStat = [...logsToStat(due, folders, fullScan, RECENT_LOGS_BETWEEN_FULL_SCANS)];
    await forEachLimited(toStat, STAT_CONCURRENCY, async (file) => {
      guard();
      const entry = entries.get(file) as Entry;
      try {
        entry.stat = await root.stat(file);
        entry.mtime = entry.stat.mtime;
        delete entry.retryAt;
      } catch {
        deferLog(entry, source, poll);
      }
    });

    let changed = false;
    const classifier = source.classify;
    if (classifier) {
      for (const file of toStat) {
        const entry = entries.get(file);
        if (!entry?.stat || !needsClassifying(entry.folder, entry.classifiedAt, entry.stat)) continue;
        const stat = entry.stat;
        const previousFolder = entry.folder;
        try {
          if (stat.size > source.maxBytes) {
            entry.folder = NOT_A_SESSION;
          } else {
            entry.folder = await root.readVersion(file, stat, (read) => classifyPrefix(metered(read), stat.size, classifier));
          }
        } catch (error) {
          if (error instanceof PollSuperseded) throw error;
          if (error instanceof UnverifiedLog) {
            deferLog(entry, source, poll);
            continue;
          }
          if (error instanceof ChangedLog || error instanceof OverBudget) {
            invalidate(entry, source);
            changed = true;
            continue;
          }
          entry.folder = NOT_CLASSIFIED_YET;
        }
        if (!sameFolder(entry.folder, previousFolder)) tails.delete(file);
        entry.classifiedAt = stat;
      }
    }
    return { candidates: recentLogs([...entries.values()], folders), changed };
  }

  async function readUsage(
    root: SessionRoot,
    entry: Entry,
    source: Source,
    guard: () => void,
  ): Promise<Tail | undefined> {
    const { file, stat } = entry;
    if (!stat) return undefined;
    const previous = tails.get(file);
    if (previous?.stat.version === stat.version && !previous.stoppedAtBudget) return previous;
    if (stat.size > source.maxBytes) return { stat, usage: null };

    let resume: Resume = { parser: source.createParser(), offset: 0, usage: null };
    try {
      return await root.readVersion(file, stat, async (unmetered) => {
        const read = metered(unmetered);
        let rewriteCheck: Buffer | undefined;
        const grown = previous && (previous.stoppedAtBudget ? stat.size >= previous.stat.size : stat.size > previous.stat.size);
        if (previous?.resume?.offset && grown && stat.identity === previous.stat.identity) {
          rewriteCheck = await readRewriteCheck(read, previous.resume);
          if (rewriteCheck) {
            resume = previous.resume;
            // A failed feed can leave the parser half-updated.
            tails.delete(file);
          }
        }
        return { stat, usage: await feedLog(read, stat.size, resume, source.maxLineBytes, guard, rewriteCheck), resume };
      });
    } catch (error) {
      if (error instanceof OverBudget) {
        if (resume.offset > 0) return { stat, usage: resume.usage, resume, stoppedAtBudget: true };
        return previous ? { ...previous, stoppedAtBudget: true } : { stat, usage: null, resume, stoppedAtBudget: true };
      }
      if (error instanceof PollSuperseded || error instanceof UnverifiedLog) throw error;
      if (error instanceof ChangedLog) {
        invalidate(entry, source);
        throw error;
      }
      return { stat, usage: null };
    }
  }

  return async function readContextUsage(isActive: () => boolean): Promise<ContextPoll> {
    const guard = () => {
      if (!isActive()) throw new PollSuperseded();
    };
    try {
      guard();
      if (!files.available()) return { kind: "usage", usage: null };
      const { paths: workspaceFolders, keys: folders } = await localWorkspaceFolders(guard);
      const folderList = [...folders].sort().join("\n");
      const poll = polls++;
      budget = readBudgetBytes;
      const fullScan = poll % POLLS_PER_FULL_SCAN === 0 || folderList !== lastFolders;
      lastFolders = folderList;

      const results: { usage: ContextUsage | null; mtime: number }[] = [];
      const nextTails = new Map<string, Tail>();
      let incomplete = false;
      for (const state of sources) {
        guard();
        if (!state.source.root || (state.source.classify && folders.size === 0)) continue;
        const root = await openSessionRoot(files, state.source.root, guard);
        if (!root) continue;
        const { candidates, changed } = await updateKnownLogs(state, root, folders, workspaceFolders, fullScan, poll, guard);
        if (changed) incomplete = true;
        let withUsage = 0;
        for (const [index, file] of candidates.entries()) {
          const entry = state.entries.get(file);
          if (!entry) continue;
          let tail: Tail | undefined;
          try {
            tail = await readUsage(root, entry, state.source, guard);
          } catch (error) {
            if (error instanceof UnverifiedLog) {
              deferLog(entry, state.source, poll);
              continue;
            }
            if (!(error instanceof ChangedLog)) throw error;
            incomplete = true;
            continue;
          }
          if (!tail) continue;
          delete entry.failures;
          if (tail.stoppedAtBudget) {
            incomplete = true;
            nextTails.set(file, tail);
            continue;
          }
          const { usage, stat } = tail;
          nextTails.set(file, index < SESSIONS_PER_SOURCE ? tail : { stat, usage });
          if (!usage) continue;
          results.push({ usage, mtime: stat.mtime });
          if (++withUsage === SESSIONS_PER_SOURCE) break;
        }
      }
      tails = nextTails;
      return isActive() && !incomplete ? { kind: "usage", usage: latestUsage(results) } : { kind: "incomplete" };
    } catch {
      return { kind: "incomplete" };
    }
  };
}
