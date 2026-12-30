import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { VerbosityConfig } from '../config/index.js';
import { IndexError, UnknownSourceError } from '../errors.js';
import { logger } from '../logger.js';
import { ALL_TOOLS, adapters } from '../parsers/registry.js';
import {
  isSessionSource,
  type SessionContext,
  type SessionParseOptions,
  type SessionSource,
  type UnifiedSession,
} from '../types/index.js';
import { discover, selectSession } from './discovery.js';
import { homeDir } from './parser-helpers.js';
import { discardSnapshot, publishSnapshot, readSnapshot } from './session-cache.js';
import { matchesCwd } from './slug.js';

const CONTINUES_DIR = path.join(homeDir(), '.continues');
const INDEX_FILE = path.join(CONTINUES_DIR, 'sessions.jsonl');
const CONTEXTS_DIR = path.join(CONTINUES_DIR, 'contexts');

// Prefix for the env fingerprint line stored in the index file
const ENV_FINGERPRINT_PREFIX = '#env:';

/**
 * Build a fingerprint of environment variables that affect parser storage paths.
 * When any of these env vars change, the cached index must be rebuilt.
 */
function computeEnvFingerprint(source?: SessionSource): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  const selectedAdapters = source ? [adapters[source]] : Object.values(adapters);
  const addEnvVar = (name: string): void => {
    if (seen.has(name)) return;
    seen.add(name);
    const val = process.env[name] || '';
    parts.push(`${name}=${val}`);
  };
  for (const adapter of selectedAdapters) {
    if (!adapter) continue;
    if (adapter.envVar) addEnvVar(adapter.envVar);
    if (adapter.extraEnvVars) {
      for (const name of adapter.extraEnvVars) addEnvVar(name);
    }
  }
  // Hash to avoid leaking user-specific paths in the on-disk cache
  return createHash('sha256').update(parts.sort().join('|')).digest('hex');
}

function sourceIndexFile(source: SessionSource): string {
  if (!isSessionSource(source)) throw new UnknownSourceError(source);
  return path.join(CONTINUES_DIR, `sessions.${source}.jsonl`);
}

function serializeSessions(sessions: UnifiedSession[]): string[] {
  return sessions.map((s) =>
    JSON.stringify({
      ...s,
      createdAt: s.createdAt.toISOString(),
      updatedAt: s.updatedAt.toISOString(),
    }),
  );
}

function writeIndexFile(indexFile: number, sessions: UnifiedSession[], source?: SessionSource): void {
  const fingerprint = `${ENV_FINGERPRINT_PREFIX}${computeEnvFingerprint(source)}`;
  fs.writeFileSync(indexFile, `${fingerprint}\n${serializeSessions(sessions).join('\n')}\n`);
}

/**
 * Ensure continues directories exist
 */
export function ensureDirectories(): void {
  try {
    if (!fs.existsSync(CONTINUES_DIR)) {
      fs.mkdirSync(CONTINUES_DIR, { recursive: true, mode: 0o700 });
    }
    if (!fs.existsSync(CONTEXTS_DIR)) {
      fs.mkdirSync(CONTEXTS_DIR, { recursive: true });
    }
  } catch (err) {
    logger.debug('index: failed to create directories', err);
  }
}

function freshIndex(source?: SessionSource) {
  const file = source === undefined ? INDEX_FILE : sourceIndexFile(source);
  return readSnapshot(file, source, `${ENV_FINGERPRINT_PREFIX}${computeEnvFingerprint(source)}`);
}

export function indexNeedsRebuild(source?: SessionSource): boolean {
  return freshIndex(source) === null;
}

/** Best-effort synchronous lookup, including readable rows from stale caches. */
export function loadIndex(source?: SessionSource): UnifiedSession[] {
  return readSnapshot(source === undefined ? INDEX_FILE : sourceIndexFile(source), source)?.sessions ?? [];
}

function publish(sessions: UnifiedSession[], source?: SessionSource, mtimeMs?: number): boolean {
  const file = source === undefined ? INDEX_FILE : sourceIndexFile(source);
  return publishSnapshot(file, (fd) => writeIndexFile(fd, sessions, source), mtimeMs);
}

/** Refresh only successful snapshots. Never cache a partial scan as a complete index. */
export async function rebuildIndex() {
  const { sessions, failed } = await discover(Object.values(adapters));
  ensureDirectories();
  const cached = !failed.length && publish(sessions);
  if (failed.length) discardSnapshot(INDEX_FILE);
  const groups = new Map<SessionSource, UnifiedSession[]>();
  for (const session of sessions) {
    const rows = groups.get(session.source) ?? [];
    rows.push(session);
    groups.set(session.source, rows);
  }
  const missed: SessionSource[] = [];
  for (const source of ALL_TOOLS) {
    if (failed.includes(source)) continue;
    if (!publish(groups.get(source) ?? [], source)) missed.push(source);
  }
  if ((!cached && !failed.length) || missed.length) {
    logger.warn('Could not persist the complete session cache. Using scanned sessions.');
  }
  return { sessions, cached, failed, missed };
}

/**
 * Build the unified session index
 */
export async function buildIndex(force = false): Promise<UnifiedSession[]> {
  if (!force) {
    const cached = freshIndex();
    if (cached) return cached.sessions;
  }
  return (await rebuildIndex()).sessions;
}

/**
 * Build or load the index for a single source without rebuilding every adapter.
 */
export async function buildSourceIndex(
  source: SessionSource,
  force = false,
  parseOptions: SessionParseOptions = { lightweight: true },
): Promise<UnifiedSession[]> {
  if (!isSessionSource(source)) throw new UnknownSourceError(source);
  const { limit, cwd, lightweight } = parseOptions;
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
    throw new IndexError('Session limit must be a positive integer');
  }
  // Scoped requests cannot satisfy a complete cache, and a lightweight hit
  // cannot satisfy a request for exact metadata.
  const scoped = cwd !== undefined || limit !== undefined;
  if (!force && !scoped) {
    if (lightweight) {
      const cached = freshIndex(source);
      if (cached) return cached.sessions;
    }
    const global = freshIndex();
    if (global) {
      const sessions = global.sessions.filter((session) => session.source === source);
      publish(sessions, source, global.mtimeMs);
      return sessions;
    }
  }

  const { sessions, failed } = await discover([adapters[source]], parseOptions);
  if (!scoped && !failed.length) {
    ensureDirectories();
    if (!publish(sessions, source)) {
      logger.warn(`Could not persist the ${source} session cache. Using scanned sessions.`);
    }
    if (force) discardSnapshot(INDEX_FILE);
  }
  return sessions;
}

/**
 * Get all sessions (auto-rebuild if stale)
 */
export async function getAllSessions(forceRebuild = false): Promise<UnifiedSession[]> {
  return buildIndex(forceRebuild);
}

/**
 * Get sessions filtered by source
 */
export async function getSessionsBySource(source: SessionSource, forceRebuild = false): Promise<UnifiedSession[]> {
  return buildSourceIndex(source, forceRebuild, { lightweight: true });
}

/**
 * Get current-working-directory sessions from the complete index.
 */
export async function getSessionsByCwd(cwd: string, forceRebuild = false): Promise<UnifiedSession[]> {
  const sessions = await buildIndex(forceRebuild);
  return sessions.filter((session) => matchesCwd(session.cwd, cwd));
}

/**
 * Find a session by ID
 */
export async function findSession(id: string): Promise<UnifiedSession | null> {
  if (!id.trim()) return null;
  return selectSession(await getAllSessions(), id);
}

/**
 * Extract context from a session based on its source
 */
export async function extractContext(session: UnifiedSession, config?: VerbosityConfig): Promise<SessionContext> {
  const adapter = adapters[session.source];
  if (!adapter) throw new UnknownSourceError(session.source);
  return adapter.extractContext(session, config);
}

/**
 * Save context to disk for cross-tool injection
 */
export function saveContext(context: SessionContext): string {
  ensureDirectories();

  const contextPath = path.join(CONTEXTS_DIR, `${context.session.id}.md`);
  fs.writeFileSync(contextPath, context.markdown);

  return contextPath;
}

/**
 * Get cached context if available
 */
export function getCachedContext(sessionId: string): string | null {
  const contextPath = path.join(CONTEXTS_DIR, `${sessionId}.md`);

  if (fs.existsSync(contextPath)) {
    return fs.readFileSync(contextPath, 'utf8');
  }

  return null;
}

/**
 * Format session for display
 */
export function formatSession(session: UnifiedSession): string {
  const tag = `[${session.source}]`;
  const source = tag.padEnd(10);
  const date = session.updatedAt.toISOString().slice(0, 16).replace('T', ' ');
  const repo = (session.repo || session.cwd.split('/').pop() || '').slice(0, 20).padEnd(20);
  const branch = (session.branch || '').slice(0, 15).padEnd(15);
  const summary = (session.summary || '').slice(0, 40);
  const id = session.id.slice(0, 12);

  return `${source} ${date}  ${repo} ${branch} ${summary.padEnd(40)} ${id}`;
}

/**
 * Format sessions as JSONL for output
 */
export function sessionsToJsonl(sessions: UnifiedSession[]): string {
  return serializeSessions(sessions).join('\n');
}
