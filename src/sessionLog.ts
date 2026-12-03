import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { UsageParser } from "./contextParser";
import { LogFolder, localFolderKey } from "./contextSelection";
import { ContextUsage } from "./types";

// How a session log's bytes become a usage figure: which version of the file
// was read, where reading left off, and when a log must be read from the start.
// Bytes arrive through an injected `ReadBytes`; nothing here opens a file.

// Classification needs the first lines only; a longer prefix is tried once if
// the short one does not settle it.
export const PREFIX_BYTES = [16 * 1024, 1024 * 1024];
// A log is read in pieces of this size, so a large one is never held whole.
const READ_CHUNK_BYTES = 256 * 1024;
// Bytes checked before the read position to notice a log rewritten in place.
const EDGE_BYTES = 64;
const NEWLINE = 0x0a;

export interface LogStat {
  mtime: number;
  size: number;
  // The file itself (device and inode); a replaced file gets a new one.
  identity: string;
  // Changes with any write.
  version: string;
}

export type ReadBytes = (start: number, length: number) => Promise<Buffer>;

// The log is not the version that was stat'ed or classified; the poll may have
// missed a session, so its result is not shown.
export class ChangedLog extends Error {}

// The poll's read budget ran out; reading resumes from `Resume.offset` next poll.
export class OverBudget extends Error {}

// Where reading a log's usage left off.
export interface Resume {
  parser: UsageParser;
  // Bytes consumed so far; an incomplete last line is read again next time.
  offset: number;
  edge?: { length: number; digest: string };
  // Inside a line too long to parse, which is skipped up to its newline.
  skipping?: boolean;
  // The parser's usage for the bytes consumed so far.
  usage: ContextUsage | null;
}

// Agent logs are append-only, so a classification holds until the file is
// replaced or shrinks. A log rewritten in place for another folder without
// shrinking would keep its old classification; that shows a wrong figure and
// exposes nothing (see ARCHITECTURE.md), so it is not checked for. An unsettled one is tried again as it grows, until its longest
// prefix has been read.
export function needsClassifying(folder: LogFolder | undefined, classifiedAt: LogStat | undefined, stat: LogStat): boolean {
  if (!classifiedAt || folder === undefined) return true;
  if (classifiedAt.identity !== stat.identity || stat.size < classifiedAt.size) return true;
  return folder === null && classifiedAt.version !== stat.version &&
    classifiedAt.size < PREFIX_BYTES[PREFIX_BYTES.length - 1];
}

// Which window a log belongs to, from its first complete lines.
export async function classifyPrefix(
  read: ReadBytes,
  size: number,
  classifier: (prefix: string) => string | false | null,
): Promise<LogFolder> {
  const pieces: Buffer[] = [];
  let offset = 0;
  for (const limit of PREFIX_BYTES) {
    const end = Math.min(limit, size);
    while (offset < end) {
      const bytes = await read(offset, Math.min(READ_CHUNK_BYTES, end - offset));
      if (bytes.length === 0) throw new ChangedLog();
      pieces.push(bytes);
      offset += bytes.length;
    }
    const prefix = Buffer.concat(pieces, offset);
    const complete = prefix.subarray(0, end === size ? end : prefix.lastIndexOf(NEWLINE) + 1);
    const cwd = classifier(complete.toString("utf8"));
    if (cwd === false) return false;
    if (cwd !== null) return localFolderKey(cwd) ?? false;
    if (end === size) break;
  }
  return null;
}

function edgeDigest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

// Reads the boundary for a resume only if it still matches the saved digest. A VS
// Code chat session log can be rewritten in place (e.g. compacted) and then grow past
// the old size; these bytes then differ and the log is read from the start.
export async function readResumeEdge(read: ReadBytes, resume: Resume): Promise<Buffer | undefined> {
  const { edge, offset } = resume;
  if (!edge) return undefined;
  const bytes = await read(offset - edge.length, edge.length);
  return bytes.length === edge.length && edgeDigest(bytes) === edge.digest ? bytes : undefined;
}

// Feeds the complete lines between `resume.offset` and `size` to the parser, in
// bounded chunks, skipping any line longer than `maxLineBytes`. If a read throws,
// `resume` still describes the lines consumed so far and can be fed again.
export async function feedLog(
  read: ReadBytes,
  size: number,
  resume: Resume,
  maxLineBytes: number,
  guard: () => void,
  edge: Buffer = Buffer.alloc(0),
): Promise<ContextUsage | null> {
  let position = resume.offset;
  let pending: Buffer[] = [];
  let pendingBytes = 0;

  // Consumes bytes without parsing them.
  function advance(bytes: Buffer): void {
    const newEdge = bytes.subarray(Math.max(0, bytes.length - EDGE_BYTES));
    const oldEdge = edge.subarray(Math.max(0, edge.length + newEdge.length - EDGE_BYTES));
    edge = Buffer.concat([oldEdge, newEdge]);
    resume.edge = { length: edge.length, digest: edgeDigest(edge) };
    resume.offset += bytes.length;
  }

  function feed(bytes: Buffer): void {
    guard();
    resume.usage = resume.parser.feed(bytes.toString("utf8"));
    advance(bytes);
  }

  // Consumes a line too long to parse, up to and including `bytes`.
  function skip(bytes: Buffer): void {
    for (const piece of pending) advance(piece);
    advance(bytes);
    pending = [];
    pendingBytes = 0;
  }

  // Keeps the start of an incomplete line for the next chunk.
  function hold(bytes: Buffer): void {
    if (bytes.length === 0) return;
    if (pendingBytes + bytes.length > maxLineBytes) {
      skip(bytes);
      resume.skipping = true;
      return;
    }
    pending.push(bytes);
    pendingBytes += bytes.length;
  }

  while (position < size) {
    const bytes = await read(position, Math.min(READ_CHUNK_BYTES, size - position));
    if (bytes.length === 0) throw new ChangedLog();
    position += bytes.length;
    let start = 0;
    if (resume.skipping || pendingBytes > 0) {
      const newline = bytes.indexOf(NEWLINE);
      if (newline === -1) {
        if (resume.skipping) advance(bytes);
        else hold(bytes);
        continue;
      }
      const lineEnd = bytes.subarray(0, newline + 1);
      if (resume.skipping || pendingBytes + newline > maxLineBytes) {
        skip(lineEnd);
        resume.skipping = false;
      } else {
        feed(Buffer.concat([...pending, lineEnd], pendingBytes + lineEnd.length));
        pending = [];
        pendingBytes = 0;
        await setImmediate();
      }
      start = newline + 1;
    }
    // A chunk is shorter than any line limit, so its complete lines are all parsed.
    const complete = Math.max(start, bytes.lastIndexOf(NEWLINE) + 1);
    if (complete > start) {
      feed(bytes.subarray(start, complete));
      await setImmediate();
    }
    hold(bytes.subarray(complete));
  }
  return resume.usage;
}
