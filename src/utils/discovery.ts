import { z } from 'zod';
import { IndexError } from '../errors.js';
import { logger } from '../logger.js';
import type { ToolAdapter } from '../parsers/registry.js';
import type { SessionParseOptions, SessionSource, UnifiedSession } from '../types/index.js';
import { SerializedSessionSchema } from '../types/schemas.js';
import { matchesCwd } from './slug.js';

const SessionSchema = SerializedSessionSchema.extend({
  createdAt: z.date(),
  updatedAt: z.date(),
});

export interface Discovery {
  sessions: UnifiedSession[];
  failed: SessionSource[];
}

/** A broken adapter or invalid timestamp must not discard unrelated sessions. */
export async function discover(tools: ToolAdapter[], options?: SessionParseOptions): Promise<Discovery> {
  const results = await Promise.allSettled(
    tools.map(async (tool) => (options ? tool.parseSessions(options) : tool.parseSessions())),
  );
  const sessions: UnifiedSession[] = [];
  const failed: SessionSource[] = [];
  let successful = 0;
  for (const [index, result] of results.entries()) {
    const source = tools[index].name;
    if (result.status === 'rejected' || !Array.isArray(result.value)) {
      failed.push(source);
      if (result.status === 'rejected') logger.debug('index: discovery failed', source, result.reason);
      continue;
    }
    let invalid = false;
    for (const row of result.value) {
      if (!SessionSchema.safeParse(row).success || row.source !== source || !row.id.trim()) {
        invalid = true;
        continue;
      }
      if (!options?.cwd || matchesCwd(row.cwd, options.cwd)) sessions.push(row);
    }
    if (invalid) failed.push(source);
    else successful++;
  }
  if (!successful && !sessions.length) throw new IndexError(`Session discovery failed for: ${failed.join(', ')}`);
  if (failed.length) {
    logger.warn(`Incomplete session discovery for: ${failed.join(', ')}. Will retry on the next scan.`);
  }
  sessions.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
  return { sessions: options?.limit === undefined ? sessions : sessions.slice(0, options.limit), failed };
}

export function selectSession(sessions: UnifiedSession[], id: string): UnifiedSession | null {
  if (!id.trim()) return null;
  const exact = sessions.filter((session) => session.id === id);
  const matches = exact.length ? exact : sessions.filter((session) => session.id.startsWith(id));
  if (matches.length > 1) {
    throw new IndexError(
      `Ambiguous session ID "${id}" (${matches.length} matches). Use a unique ID or the session picker.`,
    );
  }
  return matches[0] ?? null;
}
