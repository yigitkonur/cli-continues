import * as os from 'node:os';
import type { ConversationMessage } from '../types/index.js';
import { extractRepoFromGitUrl } from './content.js';

/**
 * Clean and truncate text for use as a session summary.
 * Collapses whitespace and newlines into a single line.
 */
export function cleanSummary(text: string, maxLen = 50): string {
  return text.replace(/\n/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

/**
 * Extract a short repo identifier from a working directory path.
 * Returns the last two path components joined with '/'.
 */
export function extractRepoFromCwd(cwd: string): string {
  if (!cwd) return '';
  const parts = cwd.split(/[\\/]/).filter(Boolean);
  if (parts.length >= 2) {
    return parts.slice(-2).join('/');
  }
  return parts[parts.length - 1] || '';
}

/**
 * Extract a repo identifier from a git URL (preferred) or fall back to cwd-based derivation.
 * Merges codex's extractRepoName + extractRepoFromCwd into one function.
 */
export function extractRepo(opts: { gitUrl?: string; cwd?: string }): string {
  if (opts.gitUrl) {
    const fromUrl = extractRepoFromGitUrl(opts.gitUrl);
    if (fromUrl) return fromUrl;
  }
  return extractRepoFromCwd(opts.cwd || '');
}

/**
 * Get the user's home directory reliably.
 * Preferred over `process.env.HOME || '~'` which doesn't expand on all platforms.
 */
export function homeDir(): string {
  return os.homedir();
}

/**
 * Trim messages to a balanced tail: keep the last `maxCount` messages
 * but ensure at least one user message is included.
 * `maxCount <= 0` means no limit (return all messages).
 * Used by multiple parsers for the handoff conversation section.
 */
export function trimMessages(messages: ConversationMessage[], maxCount = 10): ConversationMessage[] {
  if (maxCount <= 0 || messages.length <= maxCount) return messages;

  const tail = messages.slice(-maxCount);
  const hasUser = tail.some((m) => m.role === 'user');

  if (hasUser) return tail;

  // Include the last user message + everything after it, capped at maxCount
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') {
      return messages.slice(i, i + maxCount);
    }
  }

  return tail;
}

function estimateMessageTokens(message: ConversationMessage): number {
  let chars = message.content.length;
  for (const tc of message.toolCalls ?? []) {
    chars += tc.name.length;
    if (tc.arguments) chars += JSON.stringify(tc.arguments).length;
    if (tc.result) chars += tc.result.length;
  }
  return Math.ceil(chars / 4);
}

/**
 * Parse a human-friendly token budget string into a positive integer.
 * Accepts plain numbers (`80000`, `80,000`, `80_000`) and SI suffixes (`80k`, `1.5m`, `1M`, `1B`).
 * Returns `null` when invalid or <= 0.
 */
export function parseTokenBudget(input: string): number | null {
  const cleaned = input.trim().replace(/[,_]/g, '');
  const match = /^(\d+(?:\.\d+)?)([kmb])?$/i.exec(cleaned);
  if (!match) return null;

  const base = Number.parseFloat(match[1]);
  if (!Number.isFinite(base) || base <= 0) return null;

  const suffix = match[2]?.toLowerCase();
  const multiplier = suffix === 'k' ? 1_000 : suffix === 'm' ? 1_000_000 : suffix === 'b' ? 1_000_000_000 : 1;
  const value = Math.round(base * multiplier);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * Trim oldest messages so the kept tail stays within `maxTokens` (approx. 4 chars/token).
 * `maxTokens <= 0` means no limit. Always keeps at least the most recent message.
 */
export function trimMessagesToTokenBudget(
  messages: ConversationMessage[],
  maxTokens: number,
): { messages: ConversationMessage[]; droppedCount: number } {
  if (maxTokens <= 0 || messages.length === 0) {
    return { messages, droppedCount: 0 };
  }

  let used = 0;
  let startIdx = messages.length;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const tokens = estimateMessageTokens(messages[i]);
    if (startIdx < messages.length && used + tokens > maxTokens) {
      break;
    }
    used += tokens;
    startIdx = i;
  }

  return {
    messages: messages.slice(startIdx),
    droppedCount: startIdx,
  };
}
