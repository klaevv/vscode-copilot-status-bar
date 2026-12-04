import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { UsageParser } from "./contextParser";
import { LogFolder, localFolderKey } from "./contextSelection";
import { ContextUsage } from "./types";

const SHORT_PREFIX_BYTES = 16 * 1024;
const LONG_PREFIX_BYTES = 1024 * 1024;
export const CLASSIFICATION_PREFIX_BYTES = [SHORT_PREFIX_BYTES, LONG_PREFIX_BYTES];
const READ_CHUNK_BYTES = 256 * 1024;
const REWRITE_CHECK_BYTES = 64;
const NEWLINE = 0x0a;

export interface LogStat {
  mtime: number;
  size: number;
  identity: string;
  version: string;
}

export type ReadBytes = (start: number, length: number) => Promise<Buffer>;

export class ChangedLog extends Error {}

export class OverBudget extends Error {}

export interface Resume {
  parser: UsageParser;
  offset: number;
  edge?: { length: number; digest: string };
  skippingLongLine?: boolean;
  usage: ContextUsage | null;
}

// A log rewritten in place for another folder without shrinking keeps its old classification: a stale figure, not a security bug (ARCHITECTURE.md, Security).
export function needsClassifying(folder: LogFolder | undefined, classifiedAt: LogStat | undefined, stat: LogStat): boolean {
  if (!classifiedAt || folder === undefined) return true;
  if (classifiedAt.identity !== stat.identity || stat.size < classifiedAt.size) return true;
  return folder === null && classifiedAt.version !== stat.version &&
    classifiedAt.size < LONG_PREFIX_BYTES;
}

export async function classifyPrefix(
  read: ReadBytes,
  size: number,
  classifier: (prefix: string) => string | false | null,
): Promise<LogFolder> {
  const pieces: Buffer[] = [];
  let offset = 0;
  for (const limit of CLASSIFICATION_PREFIX_BYTES) {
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

export async function readResumeEdge(read: ReadBytes, resume: Resume): Promise<Buffer | undefined> {
  const { edge, offset } = resume;
  if (!edge) return undefined;
  const bytes = await read(offset - edge.length, edge.length);
  return bytes.length === edge.length && edgeDigest(bytes) === edge.digest ? bytes : undefined;
}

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

  function recordConsumed(bytes: Buffer): void {
    const newEdge = bytes.subarray(Math.max(0, bytes.length - REWRITE_CHECK_BYTES));
    const oldEdge = edge.subarray(Math.max(0, edge.length + newEdge.length - REWRITE_CHECK_BYTES));
    edge = Buffer.concat([oldEdge, newEdge]);
    resume.edge = { length: edge.length, digest: edgeDigest(edge) };
    resume.offset += bytes.length;
  }

  function feed(bytes: Buffer): void {
    guard();
    resume.usage = resume.parser.feed(bytes.toString("utf8"));
    recordConsumed(bytes);
  }

  function skipLongLine(bytes: Buffer): void {
    for (const piece of pending) recordConsumed(piece);
    recordConsumed(bytes);
    pending = [];
    pendingBytes = 0;
  }

  function holdIncompleteLine(bytes: Buffer): void {
    if (bytes.length === 0) return;
    if (pendingBytes + bytes.length > maxLineBytes) {
      skipLongLine(bytes);
      resume.skippingLongLine = true;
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
    if (resume.skippingLongLine || pendingBytes > 0) {
      const newline = bytes.indexOf(NEWLINE);
      if (newline === -1) {
        if (resume.skippingLongLine) recordConsumed(bytes);
        else holdIncompleteLine(bytes);
        continue;
      }
      const lineEnd = bytes.subarray(0, newline + 1);
      if (resume.skippingLongLine || pendingBytes + newline > maxLineBytes) {
        skipLongLine(lineEnd);
        resume.skippingLongLine = false;
      } else {
        feed(Buffer.concat([...pending, lineEnd], pendingBytes + lineEnd.length));
        pending = [];
        pendingBytes = 0;
        await setImmediate();
      }
      start = newline + 1;
    }
    const complete = Math.max(start, bytes.lastIndexOf(NEWLINE) + 1);
    if (complete > start) {
      feed(bytes.subarray(start, complete));
      await setImmediate();
    }
    holdIncompleteLine(bytes.subarray(complete));
  }
  return resume.usage;
}
