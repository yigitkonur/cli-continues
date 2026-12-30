import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { logger } from '../logger.js';
import type { SessionSource, UnifiedSession } from '../types/index.js';
import { SerializedSessionSchema } from '../types/schemas.js';
import { scanJsonlLinesSync } from './jsonl.js';

const CacheRowSchema = SerializedSessionSchema.loose();
const TTL = 5 * 60 * 1000;

interface Snapshot {
  sessions: UnifiedSession[];
  mtimeMs: number;
}

function decode(line: string, source?: SessionSource): UnifiedSession | null {
  try {
    const parsed = CacheRowSchema.safeParse(JSON.parse(line));
    if (!parsed.success) return null;
    const row = parsed.data;
    if (!row.id.trim() || (source && row.source !== source)) return null;
    if (!Number.isFinite(row.createdAt.getTime()) || !Number.isFinite(row.updatedAt.getTime())) return null;
    return row;
  } catch (err) {
    logger.debug('index: invalid cache record', err);
    return null;
  }
}

/**
 * Read metadata and rows from one open snapshot, even during concurrent renames.
 * Discovery requires a complete, fresh hit. Public loadIndex can salvage valid
 * rows from legacy or damaged files without triggering discovery.
 */
export function readSnapshot(file: string, source?: SessionSource, expectedHeader?: string): Snapshot | null {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) return null;
      const age = Date.now() - stat.mtimeMs;
      if (expectedHeader && (age < -1000 || age > TTL)) return null;

      let valid = true;
      let sawBody = false;
      const sessions: UnifiedSession[] = [];
      scanJsonlLinesSync(file, fd, (line, index) => {
        if (index === 0 && expectedHeader && line !== expectedHeader) {
          valid = false;
          return 'stop';
        }
        if (index === 0 && line.startsWith('#env:')) return 'continue';
        // An empty snapshot has a blank second line. A header alone is truncated.
        sawBody = true;
        if (!line) return 'continue';
        const session = decode(line, source);
        if (session) sessions.push(session);
        else if (expectedHeader) {
          valid = false;
          return 'stop';
        }
        return 'continue';
      });
      return valid && sawBody ? { sessions, mtimeMs: stat.mtimeMs } : null;
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    logger.debug('index: cache read failed', file, err);
    return null;
  }
}

/** Publish by rename only after the writer has closed its private file. */
export function publishSnapshot(file: string, write: (fd: number) => void, mtimeMs?: number): boolean {
  const temp = `${file}.${randomUUID()}.tmp`;
  let created = false;
  try {
    const fd = fs.openSync(temp, 'wx', 0o600);
    created = true;
    try {
      write(fd);
      // A derived cache expires with its parent. Set the timestamp before publication.
      if (mtimeMs !== undefined) fs.futimesSync(fd, new Date(), mtimeMs / 1000);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, file);
    return true;
  } catch (err) {
    logger.debug('index: cache write failed', file, err);
    if (created) discardSnapshot(temp);
    return false;
  }
}

export function discardSnapshot(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') logger.debug('index: cache cleanup failed', file, err);
  }
}
