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
import { ContextSource } from "./types";

// The inline check in contextSources lets esbuild omit the development readers.
declare const CONTEXT_USAGE_COPILOT_ONLY: boolean | undefined;

const CODEX_DAY_DIRECTORIES_SCANNED = 30;
const CODEX_DAY_DIRECTORIES_BETWEEN_FULL_SCANS = 2;
const MAX_AGENT_LINE_BYTES = 8 * 1024 * 1024;
const MAX_AGENT_LOG_BYTES = 512 * 1024 * 1024;
const MAX_CHAT_LOG_BYTES = 32 * 1024 * 1024;
const MAX_CHAT_LINE_BYTES = MAX_CHAT_LOG_BYTES; // the first line holds the whole session

export type ListDirectory = (directory: string) => Promise<string[]>;

export interface Source {
  name: ContextSource;
  root?: string;
  list(root: string, list: ListDirectory, fullScan: boolean, workspaceFolders: ReadonlySet<string>): Promise<string[]>;
  // Omitted when every log belongs to this window.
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

export function contextSources(home: string, windowSessionRoot: string | undefined): Source[] {
  const chat: Source = {
    name: "VS Code chat",
    root: windowSessionRoot,
    list: jsonLogs,
    maxBytes: MAX_CHAT_LOG_BYTES,
    maxLineBytes: MAX_CHAT_LINE_BYTES,
    createParser: createChatSessionParser,
  };

  // Shared by all windows: matched by the folder each session started in.
  const copilot: Source = {
    name: "Copilot agent",
    root: path.join(home, ".copilot", "session-state"),
    list: async (root, list) => (await list(root)).map((name) => path.join(root, name, "events.jsonl")),
    classify: parseAgentSessionCwd,
    maxBytes: MAX_AGENT_LOG_BYTES,
    maxLineBytes: MAX_AGENT_LINE_BYTES,
    createParser: createAgentSessionParser,
  };

  if (typeof CONTEXT_USAGE_COPILOT_ONLY === "undefined" || !CONTEXT_USAGE_COPILOT_ONLY) {
    return [chat, copilot, claudeSource(home), codexSource(home)];
  }
  return [chat, copilot];
}

function claudeSource(home: string): Source {
  // One directory per working directory, but paths can share a directory name.
  return {
    name: "Claude agent",
    root: path.join(home, ".claude", "projects"),
    list: async (root, list, _fullScan, workspaceFolders) => {
      const directories = [...workspaceFolders].map((folder) =>
        path.join(root, folder.replace(/[^a-zA-Z0-9]/g, "-")),
      );
      const names = new Set<string>();
      for (const directory of new Set(directories)) {
        for (const file of await jsonLogs(directory, list)) names.add(file);
      }
      return [...names];
    },
    classify: parseClaudeSessionCwd,
    maxBytes: MAX_AGENT_LOG_BYTES,
    maxLineBytes: MAX_AGENT_LINE_BYTES,
    createParser: createClaudeSessionParser,
  };
}

function codexSource(home: string): Source {
  // Filed by start date as year/month/day, for all folders.
  return {
    name: "Codex agent",
    root: path.join(home, ".codex", "sessions"),
    list: async (root, list, fullScan) => {
      const wanted = fullScan ? CODEX_DAY_DIRECTORIES_SCANNED : CODEX_DAY_DIRECTORIES_BETWEEN_FULL_SCANS;
      const days: string[] = [];
      for (const year of await subdirectories(root, list)) {
        for (const month of await subdirectories(year, list)) {
          if (days.length >= wanted) break;
          days.push(...(await subdirectories(month, list)).slice(0, wanted - days.length));
        }
        if (days.length >= wanted) break;
      }
      const names: string[] = [];
      for (const day of days) names.push(...await jsonLogs(day, list));
      return names;
    },
    classify: parseCodexSessionCwd,
    maxBytes: MAX_AGENT_LOG_BYTES,
    maxLineBytes: MAX_AGENT_LINE_BYTES,
    createParser: createCodexSessionParser,
  };
}
