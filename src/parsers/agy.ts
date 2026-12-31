import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { VerbosityConfig } from '../config/index.js';
import { getPreset } from '../config/index.js';
import { logger } from '../logger.js';
import type {
  ConversationMessage,
  SessionContext,
  SessionParseOptions,
  ToolCall,
  UnifiedSession,
} from '../types/index.js';
import { classifyToolName } from '../types/tool-names.js';
import { extractStdoutTail } from '../utils/diff.js';
import { scanJsonlFile, scanJsonlHead } from '../utils/jsonl.js';
import { generateHandoffMarkdown } from '../utils/markdown.js';
import { cleanSummary, extractRepoFromCwd, homeDir, trimMessages } from '../utils/parser-helpers.js';
import { matchesCwd } from '../utils/slug.js';
import {
  fileSummary,
  mcpSummary,
  SummaryCollector,
  searchSummary,
  shellSummary,
  truncate,
} from '../utils/tool-summarizer.js';

const SOURCE_NAME = 'agy' as const;
const TRANSCRIPT_REL_PATH = path.join('.system_generated', 'logs', 'transcript.jsonl');
const TRANSCRIPT_FULL_REL_PATH = path.join('.system_generated', 'logs', 'transcript_full.jsonl');
const MAX_HEAD_SCAN_LINES = 40;
const MAX_HEAD_SCAN_BYTES = 128 * 1024;

interface AgySummaryRow {
  conversation_id: string;
  title: string;
  preview: string;
  step_count: number;
  last_modified_time: string;
  workspace_uris: string;
  parent_conversation_id: string;
  nesting_depth: number;
}

interface AgyParsedSummary {
  id: string;
  title: string;
  preview: string;
  stepCount: number;
  updatedAt?: Date;
  cwd: string;
  isChild: boolean;
}

interface AgyToolCallRaw {
  name?: unknown;
  args?: unknown;
}

interface AgyTranscriptEntry {
  step_index?: unknown;
  source?: unknown;
  type?: unknown;
  status?: unknown;
  exit_code?: unknown;
  created_at?: unknown;
  content?: unknown;
  model?: unknown;
  tool_calls?: unknown;
}

function getAgyRoot(): string {
  const explicit = process.env.AGY_HOME?.trim();
  if (explicit) {
    if (explicit === '~') return homeDir();
    if (explicit.startsWith(`~${path.sep}`)) return path.join(homeDir(), explicit.slice(2));
    return path.resolve(explicit);
  }
  return path.join(homeDir(), '.gemini', 'antigravity-cli');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseAgyTimestamp(raw: unknown): Date | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  // Normalize "2026-12-22 14:35:56.296864567+00:00" to ISO-8601 milliseconds
  const normalized = raw
    .trim()
    .replace(' ', 'T')
    .replace(/(\.\d{3})\d+/, '$1');
  const d = new Date(normalized);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function parseWorkspaceCwd(rawUris: string): string {
  if (!rawUris) return '';
  try {
    const parsed: unknown = JSON.parse(rawUris);
    if (!Array.isArray(parsed)) return '';
    for (const entry of parsed) {
      if (typeof entry !== 'string' || !entry.trim()) continue;
      if (entry.startsWith('file://')) {
        try {
          return fileURLToPath(entry);
        } catch {
          continue;
        }
      }
      if (path.isAbsolute(entry)) return entry;
    }
  } catch {
    // ignore malformed workspace_uris
  }
  return '';
}

function unwrapArgValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return value;
}

function normalizeArgs(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    out[k] = unwrapArgValue(v);
  }
  return out;
}

function readSummaryDatabase(dbPath: string): Map<string, AgyParsedSummary> {
  const result = new Map<string, AgyParsedSummary>();
  if (!fs.existsSync(dbPath)) return result;

  try {
    const require = createRequire(import.meta.url);
    const { DatabaseSync } = require('node:sqlite') as {
      DatabaseSync: new (
        location: string,
        options?: { readOnly?: boolean },
      ) => {
        prepare: (sql: string) => { all: () => AgySummaryRow[] };
        close: () => void;
      };
    };

    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db
        .prepare(
          `SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth
           FROM conversation_summaries`,
        )
        .all();

      for (const row of rows) {
        if (!row.conversation_id) continue;
        result.set(row.conversation_id, {
          id: row.conversation_id,
          title: row.title || '',
          preview: row.preview || '',
          stepCount: typeof row.step_count === 'number' ? row.step_count : 0,
          updatedAt: parseAgyTimestamp(row.last_modified_time),
          cwd: parseWorkspaceCwd(row.workspace_uris || ''),
          isChild:
            Boolean(row.parent_conversation_id) || (typeof row.nesting_depth === 'number' && row.nesting_depth > 0),
        });
      }
    } finally {
      db.close();
    }
  } catch (err) {
    logger.debug('agy: failed to read conversation_summaries.db', dbPath, err);
  }

  return result;
}

function cleanUserInput(raw: string): string {
  const reqMatch = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (reqMatch) {
    return reqMatch[1].trim();
  }
  return raw.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '').trim();
}

async function resolveTranscriptFile(convDir: string): Promise<{ filePath: string; stat: fs.Stats } | undefined> {
  for (const relPath of [TRANSCRIPT_REL_PATH, TRANSCRIPT_FULL_REL_PATH]) {
    const candidate = path.join(convDir, relPath);
    try {
      const stat = await fs.promises.stat(candidate);
      if (stat.isFile() && stat.size > 0) {
        return { filePath: candidate, stat };
      }
    } catch {
      // try next candidate
    }
  }
  return undefined;
}

async function inspectTranscriptHead(filePath: string): Promise<{
  firstUserMessage?: string;
  firstTimestamp?: Date;
  model?: string;
  lineCount: number;
}> {
  let firstUserMessage: string | undefined;
  let firstTimestamp: Date | undefined;
  let model: string | undefined;
  let lineCount = 0;

  try {
    await scanJsonlHead(
      filePath,
      MAX_HEAD_SCAN_LINES,
      (parsed) => {
        if (!isRecord(parsed)) return 'continue';
        lineCount++;
        const entry = parsed as AgyTranscriptEntry;
        if (!firstTimestamp) {
          firstTimestamp = parseAgyTimestamp(entry.created_at);
        }
        if (
          !firstUserMessage &&
          entry.type === 'USER_INPUT' &&
          typeof entry.content === 'string' &&
          entry.content.trim()
        ) {
          const cleaned = cleanUserInput(entry.content);
          if (cleaned) firstUserMessage = cleaned;
        }
        if (!model && typeof entry.model === 'string' && entry.model.trim()) {
          model = entry.model.trim();
        }
        if (firstTimestamp && firstUserMessage && model) return 'stop';
        return 'continue';
      },
      { maxBytes: MAX_HEAD_SCAN_BYTES },
    );
  } catch (err) {
    logger.debug('agy: failed to read transcript head', filePath, err);
  }

  return { firstUserMessage, firstTimestamp, model, lineCount };
}

async function readAnnotationTitle(root: string, id: string): Promise<string | undefined> {
  const pbtxtPath = path.join(root, 'annotations', `${id}.pbtxt`);
  try {
    const raw = await fs.promises.readFile(pbtxtPath, 'utf8');
    const match = raw.match(/(?:^|\s)title:\s*"((?:\\.|[^"\\])*)"/);
    if (match?.[1]) {
      try {
        return JSON.parse(`"${match[1]}"`) as string;
      } catch {
        return match[1];
      }
    }
  } catch {
    // annotation file absent or unreadable
  }
  return undefined;
}

export async function parseAgySessions(options?: SessionParseOptions): Promise<UnifiedSession[]> {
  const root = getAgyRoot();
  const brainDir = path.join(root, 'brain');
  if (!fs.existsSync(brainDir)) return [];

  const summaryMap = readSummaryDatabase(path.join(root, 'conversation_summaries.db'));

  let dirEntries: fs.Dirent[];
  try {
    dirEntries = await fs.promises.readdir(brainDir, { withFileTypes: true });
  } catch (err) {
    logger.debug('agy: failed to read brain directory', brainDir, err);
    return [];
  }

  const sessions: UnifiedSession[] = [];

  for (const dirent of dirEntries) {
    if (!dirent.isDirectory()) continue;
    const id = dirent.name;
    const dbMeta = summaryMap.get(id);
    if (dbMeta?.isChild) continue;

    const cwd = dbMeta?.cwd || '';
    if (options?.cwd && (!cwd || !matchesCwd(cwd, options.cwd))) {
      continue;
    }

    const resolved = await resolveTranscriptFile(path.join(brainDir, id));
    if (!resolved) continue;

    const [head, annotationTitle] = await Promise.all([
      inspectTranscriptHead(resolved.filePath),
      readAnnotationTitle(root, id),
    ]);
    const rawSummary = annotationTitle || dbMeta?.title || dbMeta?.preview || head.firstUserMessage || '';
    const summary = cleanSummary(rawSummary) || undefined;
    const createdAt = head.firstTimestamp || resolved.stat.birthtime || resolved.stat.mtime;
    const updatedAt = dbMeta?.updatedAt || resolved.stat.mtime;

    sessions.push({
      id,
      source: SOURCE_NAME,
      cwd,
      repo: extractRepoFromCwd(cwd),
      summary,
      lines: dbMeta?.stepCount || head.lineCount,
      bytes: resolved.stat.size,
      createdAt,
      updatedAt,
      originalPath: resolved.filePath,
      model: head.model,
    });
  }

  sessions.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
  if (options?.limit && options.limit > 0) {
    return sessions.slice(0, options.limit);
  }
  return sessions;
}

export async function extractAgyContext(session: UnifiedSession, config?: VerbosityConfig): Promise<SessionContext> {
  const cfg = config ?? getPreset('standard');
  const messages: ConversationMessage[] = [];
  const collector = new SummaryCollector(cfg);
  const filesModifiedSet = new Set<string>();
  let pendingTasks: string[] = [];

  const pendingCalls: Array<{
    name: string;
    args: Record<string, unknown>;
    toolCallObj: ToolCall;
  }> = [];

  const flushPendingCalls = (): void => {
    while (pendingCalls.length > 0) {
      const unpaired = pendingCalls.shift();
      if (unpaired) {
        recordToolSample(collector, unpaired.name, unpaired.args, '', undefined, cfg);
      }
    }
  };

  try {
    await scanJsonlFile(session.originalPath, (parsed) => {
      if (!isRecord(parsed)) return 'continue';
      const entry = parsed as AgyTranscriptEntry;
      const timestamp = parseAgyTimestamp(entry.created_at);
      const entryType = typeof entry.type === 'string' ? entry.type : '';
      const content = typeof entry.content === 'string' ? entry.content : '';

      if (entryType === 'USER_INPUT') {
        flushPendingCalls();
        const cleaned = cleanUserInput(content);
        if (cleaned) {
          messages.push({
            role: 'user',
            content: cleaned,
            timestamp,
          });
        }
        return 'continue';
      }

      if (entryType === 'PLANNER_RESPONSE') {
        flushPendingCalls();
        const toolCalls: ToolCall[] = [];
        const rawCalls = Array.isArray(entry.tool_calls) ? (entry.tool_calls as AgyToolCallRaw[]) : [];

        for (const rc of rawCalls) {
          if (!isRecord(rc) || typeof rc.name !== 'string') continue;
          const name = rc.name;
          const args = normalizeArgs(rc.args);

          if (name === 'update_steps' && Array.isArray(args.steps)) {
            pendingTasks = [];
            for (const step of args.steps) {
              if (isRecord(step) && typeof step.title === 'string') {
                const status = typeof step.status === 'string' ? step.status : '';
                if (status === 'pending' || status === 'in_progress') {
                  pendingTasks.push(`[${status}] ${step.title}`);
                }
              }
            }
          }

          const toolCallObj: ToolCall = {
            name,
            arguments: args,
          };
          toolCalls.push(toolCallObj);
          pendingCalls.push({ name, args, toolCallObj });
        }

        if (content.trim()) {
          messages.push({
            role: 'assistant',
            content: content.trim(),
            timestamp,
            toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
          });
        }
        return 'continue';
      }

      if (entryType === 'GENERIC') {
        const exitCode = typeof entry.exit_code === 'number' ? entry.exit_code : undefined;
        const status = typeof entry.status === 'string' ? entry.status : '';
        const failed =
          status === 'ERROR' || (exitCode !== undefined && exitCode !== 0) || content.startsWith('Encountered error');

        const paired = pendingCalls.shift();
        if (paired) {
          paired.toolCallObj.result = content ? truncate(content, 500) : undefined;
          paired.toolCallObj.success = !failed;
          if (exitCode !== undefined) {
            paired.toolCallObj.metadata = { exitCode };
          }
          if (
            !failed &&
            (paired.name === 'write_file' || paired.name === 'edit_file') &&
            typeof paired.args.Path === 'string' &&
            paired.args.Path.trim()
          ) {
            filesModifiedSet.add(paired.args.Path.trim());
          }
          recordToolSample(collector, paired.name, paired.args, content, exitCode, cfg, failed);
        }
      }
      return 'continue';
    });
  } catch (err) {
    logger.debug('agy: failed to read transcript', session.originalPath, err);
  }

  flushPendingCalls();

  const recentMessages = trimMessages(messages, cfg.recentMessages);
  const filesModified = Array.from(filesModifiedSet);
  const toolSummaries = collector.getSummaries();
  const markdown = generateHandoffMarkdown(
    session,
    recentMessages,
    filesModified,
    pendingTasks,
    toolSummaries,
    undefined,
    cfg,
  );

  return {
    session,
    recentMessages,
    filesModified,
    pendingTasks,
    toolSummaries,
    markdown,
  };
}

function recordToolSample(
  collector: SummaryCollector,
  name: string,
  args: Record<string, unknown>,
  result: string,
  exitCode: number | undefined,
  cfg: VerbosityConfig,
  failed?: boolean,
): void {
  const category = classifyToolName(name);
  if (!category) return;

  if (category === 'shell') {
    const cmd = typeof args.CommandLine === 'string' ? args.CommandLine : '';
    const resultHint = exitCode !== undefined ? `exit code: ${exitCode}` : undefined;
    const isError = failed ?? (exitCode !== undefined ? exitCode !== 0 : undefined);
    collector.add(name, shellSummary(cmd || name, resultHint), {
      isError,
      data: {
        category: 'shell',
        command: cmd,
        exitCode,
        errored: isError,
        stdoutTail: result ? extractStdoutTail(result, cfg.shell.stdoutLines) : undefined,
      },
    });
    return;
  }

  if (category === 'read' || category === 'write' || category === 'edit') {
    const filePath = typeof args.Path === 'string' ? args.Path : '';
    collector.add(name, fileSummary(category, filePath || '<unknown>'), {
      filePath,
      isWrite: !failed && (category === 'write' || category === 'edit'),
      isError: failed,
      data: {
        category,
        filePath,
      },
    });
    return;
  }

  if (category === 'search') {
    const query = typeof args.query === 'string' ? args.query : '';
    collector.add(name, searchSummary(query || name), {
      data: {
        category: 'search',
        query,
      },
    });
    return;
  }

  const argKeys = Object.keys(args).slice(0, 5).join(', ');
  collector.add(name, mcpSummary(name, argKeys));
}
