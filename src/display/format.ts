import path from 'node:path';
import chalk from 'chalk';
import { adapters } from '../parsers/registry.js';
import type { SessionSource, UnifiedSession } from '../types/index.js';
import { homeDir } from '../utils/parser-helpers.js';

/**
 * Source-specific colors for consistent branding -- derived from the adapter registry
 */
export const sourceColors = Object.fromEntries(Object.values(adapters).map((a) => [a.name, a.color])) as Record<
  SessionSource,
  (s: string) => string
>;

const REPO_MAX = 30;
const MIN_SUMMARY = 20;

function truncateEnd(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

function repoName(session: UnifiedSession): string {
  const cwd = session.cwd || '';
  if (!cwd) return session.repo || '';

  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');
  const cwdN = norm(cwd);
  const homeN = norm(homeDir());
  const isHome = cwdN.toLowerCase() === homeN.toLowerCase();
  const underHome = isHome || cwdN.toLowerCase().startsWith(`${homeN.toLowerCase()}/`);

  const rel = underHome ? (isHome ? '' : cwdN.slice(homeN.length + 1)) : cwdN;
  const tail = rel.split('/').filter(Boolean).slice(-2).join(path.sep);

  if (underHome) return tail ? `~${path.sep}${tail}` : '~';
  return tail || session.repo || '';
}

function terminalWidth(): number {
  return process.stdout.columns && process.stdout.columns > 0 ? process.stdout.columns : 120;
}

/**
 * Format session with colors in columnar layout
 * Format: [source]  YYYY-MM-DD HH:MM  project-name  summary...  session-id
 * Column widths adapt to the terminal; the session id is always shown in full.
 */
export function formatSessionColored(session: UnifiedSession): string {
  const colorFn = sourceColors[session.source] || chalk.white;
  const source = colorFn(`[${session.source}]`.padEnd(10));

  const date = chalk.gray(session.updatedAt.toISOString().slice(0, 16).replace('T', ' '));

  const repoRaw = truncateEnd(repoName(session), REPO_MAX);
  const repo = chalk.cyan(repoRaw);

  const idText = session.id;
  // Fixed widths: source(10) + ' ' + date(16) + '  ' + repo + '  ' + '  ' + id
  const fixed = 10 + 1 + 16 + 2 + repoRaw.length + 2 + 2 + idText.length;
  const summaryMax = Math.max(MIN_SUMMARY, terminalWidth() - fixed);

  const summaryRaw = session.summary || '(no summary)';
  const summaryText = truncateEnd(summaryRaw, summaryMax);
  const summary = (session.summary ? chalk.white(summaryText) : chalk.gray(summaryText)).padEnd(summaryMax);

  const id = chalk.gray(idText);

  return `${source} ${date}  ${repo}  ${summary}  ${id}`;
}

/**
 * Format session for clack select - simpler, cleaner
 */
export function formatSessionForSelect(session: UnifiedSession): string {
  const colorFn = sourceColors[session.source] || chalk.white;
  const source = colorFn(`[${session.source}]`.padEnd(10));
  const date = session.updatedAt.toISOString().slice(0, 16).replace('T', ' ');

  const repoText = truncateEnd(repoName(session), REPO_MAX);
  const repo = chalk.cyan(repoText);

  const fixed = 10 + 2 + 16 + 2 + repoText.length + 2;
  const summaryMax = Math.max(MIN_SUMMARY, terminalWidth() - fixed);
  const summaryRaw = session.summary || '(no summary)';
  const summary = truncateEnd(summaryRaw, summaryMax);

  return `${source}  ${date}  ${repo}  ${summary}`;
}
