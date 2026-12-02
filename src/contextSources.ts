import * as path from "node:path";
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

// Where each tool keeps its session logs and how they are read. Adding a tool
// means adding an entry here and its parser; no new file access is needed.

// Codex files sessions by start date; older days are not scanned.
const CODEX_DAYS = 30;
// A single agent log line longer than this is skipped; usage records are small.
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const MAX_AGENT_LOG_BYTES = 512 * 1024 * 1024;
// The VS Code parser retains the replayed state between reads. Its first line
// holds the whole session, so any line up to the log limit is read.
const MAX_CHAT_LOG_BYTES = 32 * 1024 * 1024;

export type ListDirectory = (directory: string) => Promise<string[]>;

export interface Source {
  // The session directory. No log may resolve outside it.
  root?: string;
  // Candidate log files; on a partial scan, a source may list only its newest.
  list(root: string, list: ListDirectory, fullScan: boolean, workspaceFolders: ReadonlySet<string>): Promise<string[]>;
  // What a log's first lines say about where it was started; omitted for a
  // source whose logs all belong to this window.
  classify?: (prefix: string) => string | false | null;
  maxBytes: number;
  maxLineBytes: number;
  createParser: () => UsageParser;
}

const jsonLogs = async (directory: string, list: ListDirectory) =>
  (await list(directory)).filter((name) => name.endsWith(".jsonl")).map((name) => path.join(directory, name));

const subdirectories = async (directory: string, list: ListDirectory) =>
  (await list(directory))
    .filter((name) => /^\d+$/.test(name))
    .sort()
    .reverse()
    .map((name) => path.join(directory, name));

// `chatSessions` is this window's VS Code chat directory, if it is local.
export function contextSources(home: string, chatSessions: string | undefined): Source[] {
  const chat: Source = {
    root: chatSessions,
    list: jsonLogs,
    maxBytes: MAX_CHAT_LOG_BYTES,
    maxLineBytes: MAX_CHAT_LOG_BYTES,
    createParser: createChatSessionParser,
  };

  // Copilot agent sessions live in one directory for all windows, so they are
  // matched to this window by the folder they were started in.
  const copilot: Source = {
    root: path.join(home, ".copilot", "session-state"),
    list: async (root, list) => (await list(root)).map((name) => path.join(root, name, "events.jsonl")),
    classify: parseAgentSessionCwd,
    maxBytes: MAX_AGENT_LOG_BYTES,
    maxLineBytes: MAX_LINE_BYTES,
    createParser: createAgentSessionParser,
  };

  // Claude sessions are grouped into one directory per working directory. Different
  // paths can share a directory name, so each log's own working directory decides.
  const claude: Source = {
    root: path.join(home, ".claude", "projects"),
    list: async (root, list, _fullScan, workspaceFolders) => {
      const directories = [...workspaceFolders].map((folder) =>
        path.join(root, folder.replace(/[^a-zA-Z0-9]/g, "-")),
      );
      const names = await Promise.all(directories.map((directory) => jsonLogs(directory, list)));
      return [...new Set(names.flat())];
    },
    classify: parseClaudeSessionCwd,
    maxBytes: MAX_AGENT_LOG_BYTES,
    maxLineBytes: MAX_LINE_BYTES,
    createParser: createClaudeSessionParser,
  };

  // Codex sessions are filed as sessions/year/month/day for all folders. Sessions
  // are filed by start date, so between full scans only the newest days are listed.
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
    maxBytes: MAX_AGENT_LOG_BYTES,
    maxLineBytes: MAX_LINE_BYTES,
    createParser: createCodexSessionParser,
  };

  return [chat, copilot, claude, codex];
}
