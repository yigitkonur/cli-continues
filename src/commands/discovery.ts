import type { Ora } from 'ora';
import type { SessionSource, UnifiedSession } from '../types/index.js';
import { getAllSessions, getSessionsBySource } from '../utils/index.js';

/** Keep spinners out of machine-readable output, including on discovery errors. */
export async function loadSessions(
  source: SessionSource | undefined,
  rebuild: boolean | undefined,
  spinner?: Ora,
): Promise<UnifiedSession[]> {
  spinner?.start();
  try {
    return await (source ? getSessionsBySource(source, rebuild) : getAllSessions(rebuild));
  } finally {
    spinner?.stop();
  }
}

export function countBySource(sessions: UnifiedSession[]): [SessionSource, number][] {
  const counts = new Map<SessionSource, number>();
  for (const { source } of sessions) counts.set(source, (counts.get(source) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]);
}
