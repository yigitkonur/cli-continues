import * as fs from 'node:fs';
import * as path from 'node:path';
import type { VerbosityConfig } from '../config/index.js';
import { getPreset } from '../config/index.js';
import { logger } from '../logger.js';
import type {
  ConversationMessage,
  SessionContext,
  SessionNotes,
  SessionParseOptions,
  UnifiedSession,
} from '../types/index.js';
import { findFiles } from '../utils/fs-helpers.js';
import { readJsonlFile, scanJsonlFile, scanJsonlHead } from '../utils/jsonl.js';
import { generateHandoffMarkdown } from '../utils/markdown.js';
import { cleanSummary, extractRepoFromCwd, homeDir, trimMessages } from '../utils/parser-helpers.js';
import {
  fetchSummary,
  fileSummary,
  grepSummary,
  mcpSummary,
  SummaryCollector,
  searchSummary,
  shellSummary,
  subagentSummary,
} from '../utils/tool-summarizer.js';

function getVibeSessionsDir(): string {
  const configured = process.env.VIBE_HOME?.trim();
  const base = configured ? path.resolve(configured) : path.join(homeDir(), '.vibe');
  return path.join(base, 'logs', 'session');
}

interface VibeMeta {
  session_id?: string;
  start_time?: string;
  end_time?: string;
  title?: string;
  environment?: { working_directory?: string };
  origin_directory?: string;
  git_branch?: string;
  config?: { active_model?: string; model_name?: string };
}

interface VibeListingSummary {
  entry?: {
    session_id?: string;
    session?: {
      id?: string;
      title?: string;
      preview?: string;
      createdAt?: number;
      updatedAt?: number;
    };
    metadata?: {
      cwd?: string;
      active_model?: string;
    };
  };
}

interface VibeToolCall {
  function?: { name?: string; arguments?: string };
}

interface VibeMessage {
  role?: string;
  content?: string;
  injected?: boolean;
  tool_calls?: VibeToolCall[];
}

interface VibeJournalRecord {
  type?: string;
  payload?: {
    delta?: Array<{
      op?: string;
      entry?: {
        type?: string;
        role?: string;
        text?: string;
        content?: string | Array<{ type?: string; text?: string }>;
        createdAt?: number;
        detail?: {
          kind?: string;
          callId?: string;
          toolName?: string;
          input?: Record<string, unknown>;
        };
        state?: {
          status?: string;
          outputText?: string;
        };
      };
    }>;
  };
}

function normalizeVibeToolName(rawName: string): string {
  const lower = rawName.trim().toLowerCase();
  const dotIdx = lower.lastIndexOf('.');
  return dotIdx >= 0 ? lower.slice(dotIdx + 1) : lower;
}

function recordVibeToolCall(
  collector: SummaryCollector,
  rawName: string,
  args: Record<string, unknown>,
  pendingTasks: string[],
  isError?: boolean,
): void {
  const name = normalizeVibeToolName(rawName);
  switch (name) {
    case 'bash': {
      const cmd = String(args.command ?? '').trim();
      if (cmd) collector.add('shell', shellSummary(cmd), { isError });
      break;
    }
    case 'read_file':
    case 'read': {
      const filePath = String(args.path ?? args.file_path ?? '').trim();
      if (filePath) collector.add('read', fileSummary('read', filePath), { filePath, isError });
      break;
    }
    case 'write_file':
    case 'write': {
      const filePath = String(args.path ?? args.file_path ?? '').trim();
      if (filePath) collector.add('write', fileSummary('write', filePath), { filePath, isWrite: true, isError });
      break;
    }
    case 'search_replace':
    case 'edit': {
      const filePath = String(args.file_path ?? args.path ?? '').trim();
      if (filePath) collector.add('edit', fileSummary('edit', filePath), { filePath, isWrite: true, isError });
      break;
    }
    case 'grep': {
      const pattern = String(args.pattern ?? '').trim();
      const searchPath = String(args.path ?? '').trim();
      if (pattern) collector.add('grep', grepSummary(pattern, searchPath || undefined), { isError });
      break;
    }
    case 'web_search': {
      const query = String(args.query ?? '').trim();
      if (query) collector.add('search', searchSummary(query), { isError });
      break;
    }
    case 'web_fetch': {
      const url = String(args.url ?? '').trim();
      if (url) collector.add('fetch', fetchSummary(url), { isError });
      break;
    }
    case 'task': {
      const taskDesc = String(args.task ?? args.description ?? '').trim();
      const agent = String(args.agent ?? 'explore').trim();
      if (taskDesc) collector.add('task', subagentSummary(taskDesc.slice(0, 80), agent), { isError });
      break;
    }
    case 'todo':
    case 'todo_write':
    case 'update_todos': {
      const todos = Array.isArray(args.todos) ? args.todos : [];
      for (const item of todos) {
        if (typeof item === 'object' && item !== null) {
          const rec = item as Record<string, unknown>;
          const content = String(rec.content ?? rec.title ?? '').trim();
          const status = String(rec.status ?? '').toLowerCase();
          if (content && status !== 'completed' && status !== 'cancelled') {
            pendingTasks.push(content);
          }
        }
      }
      break;
    }
    default: {
      collector.add('mcp', mcpSummary(rawName, JSON.stringify(args).slice(0, 80)), { isError });
      break;
    }
  }
}

function extractEntryText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((b): b is { type?: string; text?: string } => typeof b === 'object' && b !== null)
    .filter((b) => !b.type || b.type === 'text' || b.type === 'input_text')
    .map((b) => (typeof b.text === 'string' ? b.text : ''))
    .join('\n')
    .trim();
}

export async function parseMistralVibeSessions(_options?: SessionParseOptions): Promise<UnifiedSession[]> {
  const sessionsDir = getVibeSessionsDir();
  if (!fs.existsSync(sessionsDir)) return [];

  const sessionDirs = findFiles(sessionsDir, {
    match: (entry) => entry.name === 'meta.json',
    maxDepth: 3,
  }).map((f) => path.dirname(f));

  const sessions: UnifiedSession[] = [];
  const seenIds = new Set<string>();

  for (const dir of sessionDirs) {
    try {
      const metaPath = path.join(dir, 'meta.json');
      const messagesPath = path.join(dir, 'messages.jsonl');
      const journalDir = path.join(dir, 'journal');
      const listingPath = path.join(dir, 'listing-summary.json');

      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as VibeMeta;
      const id = meta.session_id ?? path.basename(dir);
      if (seenIds.has(id)) continue;

      if (fs.existsSync(messagesPath)) {
        const stats = fs.statSync(messagesPath);
        const cwd = meta.environment?.working_directory ?? meta.origin_directory ?? '';
        const createdAt = new Date(meta.start_time ?? stats.birthtimeMs);
        const updatedAt = new Date(meta.end_time ?? stats.mtimeMs);

        let firstUserText = '';
        let hasConversation = false;
        await scanJsonlHead(messagesPath, 30, (parsed) => {
          const msg = parsed as VibeMessage;
          if (msg.injected || (msg.role !== 'user' && msg.role !== 'assistant')) return 'continue';
          const text = msg.content?.trim() ?? '';
          if (!text) return 'continue';
          hasConversation = true;
          if (msg.role === 'user' && !firstUserText) firstUserText = text;
          return firstUserText ? 'stop' : 'continue';
        });
        if (!hasConversation) continue;

        const summary = cleanSummary(meta.title && meta.title.length > 0 ? meta.title : firstUserText) || undefined;

        seenIds.add(id);
        sessions.push({
          id,
          source: 'mistral-vibe',
          cwd,
          repo: extractRepoFromCwd(cwd),
          branch: meta.git_branch,
          summary,
          lines: 0,
          bytes: stats.size,
          createdAt,
          updatedAt,
          originalPath: dir,
          model: meta.config?.active_model ?? meta.config?.model_name,
        });
      } else if (fs.existsSync(journalDir) || fs.existsSync(listingPath)) {
        let listing: VibeListingSummary | undefined;
        if (fs.existsSync(listingPath)) {
          try {
            listing = JSON.parse(fs.readFileSync(listingPath, 'utf-8')) as VibeListingSummary;
          } catch (err) {
            logger.debug('mistral-vibe: invalid listing-summary.json', listingPath, err);
          }
        }

        const journalFiles = fs.existsSync(journalDir)
          ? fs
              .readdirSync(journalDir)
              .filter((f) => f.endsWith('.jsonl'))
              .sort()
          : [];
        if (journalFiles.length === 0 && !listing?.entry?.session?.preview) continue;

        let totalBytes = 0;
        let latestMtime = 0;
        for (const jf of journalFiles) {
          const st = fs.statSync(path.join(journalDir, jf));
          totalBytes += st.size;
          if (st.mtimeMs > latestMtime) latestMtime = st.mtimeMs;
        }

        const metaStats = fs.statSync(metaPath);
        const cwd = meta.environment?.working_directory ?? meta.origin_directory ?? listing?.entry?.metadata?.cwd ?? '';
        const createdAt = new Date(meta.start_time ?? listing?.entry?.session?.createdAt ?? metaStats.birthtimeMs);
        const updatedAt = new Date(
          meta.end_time ?? listing?.entry?.session?.updatedAt ?? (latestMtime || metaStats.mtimeMs),
        );
        const rawTitle = meta.title ?? listing?.entry?.session?.title ?? listing?.entry?.session?.preview ?? '';
        const summary = cleanSummary(rawTitle) || undefined;

        seenIds.add(id);
        sessions.push({
          id,
          source: 'mistral-vibe',
          cwd,
          repo: extractRepoFromCwd(cwd),
          branch: meta.git_branch,
          summary,
          lines: 0,
          bytes: totalBytes || metaStats.size,
          createdAt,
          updatedAt,
          originalPath: dir,
          model: meta.config?.active_model ?? meta.config?.model_name ?? listing?.entry?.metadata?.active_model,
        });
      }
    } catch (err) {
      logger.debug('mistral-vibe: skipping unparseable session', dir, err);
    }
  }

  return sessions.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
}

export async function extractMistralVibeContext(
  session: UnifiedSession,
  config?: VerbosityConfig,
): Promise<SessionContext> {
  const resolvedConfig = config ?? getPreset('standard');
  const collector = new SummaryCollector(resolvedConfig);

  const messagesPath = path.join(session.originalPath, 'messages.jsonl');
  const journalDir = path.join(session.originalPath, 'journal');

  const recentMessages: ConversationMessage[] = [];
  const pendingTasks: string[] = [];
  const reasoningHighlights: string[] = [];
  let compactSummary: string | undefined;
  let pendingToolCalls: NonNullable<ConversationMessage['toolCalls']> = [];

  const flushPendingToolCalls = (timestamp?: Date): void => {
    if (pendingToolCalls.length === 0) return;
    recentMessages.push({ role: 'assistant', content: '', timestamp, toolCalls: pendingToolCalls });
    pendingToolCalls = [];
  };

  const attachToolCallToLastAssistant = (toolCall: NonNullable<ConversationMessage['toolCalls']>[number]): void => {
    const last = recentMessages.at(-1);
    if (last?.role === 'assistant') {
      last.toolCalls ??= [];
      last.toolCalls.push(toolCall);
      return;
    }
    pendingToolCalls.push(toolCall);
  };

  if (fs.existsSync(messagesPath)) {
    const messages = await readJsonlFile<VibeMessage>(messagesPath);
    for (const msg of messages) {
      if (msg.injected) continue;

      if ((msg.role === 'user' || msg.role === 'assistant') && msg.content?.trim()) {
        recentMessages.push({ role: msg.role as 'user' | 'assistant', content: msg.content.trim() });
      }

      if (msg.role === 'assistant' && msg.tool_calls) {
        for (const tc of msg.tool_calls) {
          const name = tc.function?.name ?? '';
          if (!name) continue;
          let args: Record<string, unknown> = {};
          try {
            args = JSON.parse(tc.function?.arguments ?? '{}') as Record<string, unknown>;
          } catch {
            continue;
          }
          recordVibeToolCall(collector, name, args, pendingTasks);
        }
      }
    }
  } else if (fs.existsSync(journalDir)) {
    const journalFiles = fs
      .readdirSync(journalDir)
      .filter((f) => f.endsWith('.jsonl'))
      .sort()
      .map((f) => path.join(journalDir, f));

    for (const jf of journalFiles) {
      await scanJsonlFile(jf, (parsed: unknown) => {
        const rec = parsed as VibeJournalRecord;
        if (rec.type !== 'projection_delta' || !Array.isArray(rec.payload?.delta)) return 'continue';

        for (const d of rec.payload.delta) {
          if (d.op !== 'append_entry' || !d.entry) continue;
          const entry = d.entry;

          if (entry.type === 'message' && (entry.role === 'user' || entry.role === 'assistant')) {
            const text = extractEntryText(entry.content);
            if (text) {
              if (entry.role === 'user' && /^\[Imported conversation summary\]\s*/i.test(text)) {
                compactSummary = text.replace(/^\[Imported conversation summary\]\s*/i, '').trim();
              } else {
                const timestamp = typeof entry.createdAt === 'number' ? new Date(entry.createdAt) : undefined;
                if (entry.role === 'user') {
                  flushPendingToolCalls(timestamp);
                  recentMessages.push({ role: 'user', content: text, timestamp });
                } else {
                  const carried = pendingToolCalls.length > 0 ? pendingToolCalls : undefined;
                  pendingToolCalls = [];
                  recentMessages.push({
                    role: 'assistant',
                    content: text,
                    timestamp,
                    ...(carried ? { toolCalls: carried } : {}),
                  });
                }
              }
            }
          } else if (entry.type === 'reasoning' && typeof entry.text === 'string' && entry.text.trim()) {
            if (reasoningHighlights.length < 10) {
              reasoningHighlights.push(entry.text.trim());
            }
          } else if (entry.type === 'effect' && entry.detail?.kind === 'tool' && entry.detail.toolName) {
            const isError = entry.state?.status === 'error' || entry.state?.status === 'failed';
            recordVibeToolCall(collector, entry.detail.toolName, entry.detail.input ?? {}, pendingTasks, isError);
            attachToolCallToLastAssistant({
              name: entry.detail.toolName,
              ...(entry.detail.callId ? { id: entry.detail.callId } : {}),
              arguments: entry.detail.input ?? {},
              ...(entry.state?.outputText !== undefined ? { result: entry.state.outputText } : {}),
              success: !isError,
            });
          }
        }
        return 'continue';
      });
    }
    flushPendingToolCalls();

    // Fallback for compacted unified sessions where entries live in projection_state chunks
    if (recentMessages.length === 0) {
      try {
        const currentPath = path.join(session.originalPath, 'CURRENT');
        if (fs.existsSync(currentPath)) {
          const current = JSON.parse(fs.readFileSync(currentPath, 'utf-8')) as { generation?: string };
          if (current.generation) {
            const manifestPath = path.join(session.originalPath, 'generations', current.generation, 'manifest.json');
            if (fs.existsSync(manifestPath)) {
              const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as {
                projection_state?: { chunks?: string[] };
              };
              for (const hash of manifest.projection_state?.chunks ?? []) {
                const chunkPath = path.join(session.originalPath, 'chunks', `${hash}.json`);
                if (!fs.existsSync(chunkPath)) continue;
                const entries = JSON.parse(fs.readFileSync(chunkPath, 'utf-8')) as Array<{
                  type?: string;
                  role?: string;
                  text?: string;
                  content?: unknown;
                  createdAt?: number;
                  detail?: { kind?: string; callId?: string; toolName?: string; input?: Record<string, unknown> };
                  state?: { status?: string; outputText?: string };
                }>;
                if (!Array.isArray(entries)) continue;
                for (const entry of entries) {
                  if (entry.type === 'message' && (entry.role === 'user' || entry.role === 'assistant')) {
                    const text = extractEntryText(entry.content);
                    if (text) {
                      if (entry.role === 'user' && /^\[Imported conversation summary\]\s*/i.test(text)) {
                        compactSummary = text.replace(/^\[Imported conversation summary\]\s*/i, '').trim();
                      } else {
                        const timestamp = typeof entry.createdAt === 'number' ? new Date(entry.createdAt) : undefined;
                        if (entry.role === 'user') {
                          flushPendingToolCalls(timestamp);
                          recentMessages.push({ role: 'user', content: text, timestamp });
                        } else {
                          const carried = pendingToolCalls.length > 0 ? pendingToolCalls : undefined;
                          pendingToolCalls = [];
                          recentMessages.push({
                            role: 'assistant',
                            content: text,
                            timestamp,
                            ...(carried ? { toolCalls: carried } : {}),
                          });
                        }
                      }
                    }
                  } else if (entry.type === 'reasoning' && typeof entry.text === 'string' && entry.text.trim()) {
                    if (reasoningHighlights.length < 10) {
                      reasoningHighlights.push(entry.text.trim());
                    }
                  } else if (entry.type === 'effect' && entry.detail?.kind === 'tool' && entry.detail.toolName) {
                    const isError = entry.state?.status === 'error' || entry.state?.status === 'failed';
                    recordVibeToolCall(
                      collector,
                      entry.detail.toolName,
                      entry.detail.input ?? {},
                      pendingTasks,
                      isError,
                    );
                    attachToolCallToLastAssistant({
                      name: entry.detail.toolName,
                      ...(entry.detail.callId ? { id: entry.detail.callId } : {}),
                      arguments: entry.detail.input ?? {},
                      ...(entry.state?.outputText !== undefined ? { result: entry.state.outputText } : {}),
                      success: !isError,
                    });
                  }
                }
              }
              flushPendingToolCalls();
            }
          }
        }
      } catch (err) {
        logger.debug('mistral-vibe: failed to read unified projection chunks', session.originalPath, err);
      }
    }

    // Native compaction summaries live in the checkpoint-view chunks referenced
    // by manifest.checkpoint.chunks, inside <compaction_summary> tags.
    if (!compactSummary) {
      try {
        const currentPath = path.join(session.originalPath, 'CURRENT');
        if (fs.existsSync(currentPath)) {
          const current = JSON.parse(fs.readFileSync(currentPath, 'utf-8')) as { generation?: string };
          if (current.generation) {
            const manifestPath = path.join(session.originalPath, 'generations', current.generation, 'manifest.json');
            if (fs.existsSync(manifestPath)) {
              const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as {
                checkpoint?: { chunks?: string[] };
              };
              for (const hash of manifest.checkpoint?.chunks ?? []) {
                const chunkPath = path.join(session.originalPath, 'chunks', `${hash}.json`);
                if (!fs.existsSync(chunkPath)) continue;
                const items = JSON.parse(fs.readFileSync(chunkPath, 'utf-8')) as Array<{
                  message?: { content?: Array<{ text?: string }> };
                }>;
                if (!Array.isArray(items)) continue;
                for (const item of items) {
                  const text = item.message?.content?.map((c) => c.text ?? '').join('\n') ?? '';
                  const match = /<compaction_summary>\s*([\s\S]*?)\s*<\/compaction_summary>/.exec(text);
                  if (match?.[1]?.trim()) {
                    compactSummary = match[1].trim();
                    break;
                  }
                }
                if (compactSummary) break;
              }
            }
          }
        }
      } catch (err) {
        logger.debug(
          'mistral-vibe: failed to read checkpoint chunks for compaction summary',
          session.originalPath,
          err,
        );
      }
    }
  }

  const trimmed = trimMessages(recentMessages, resolvedConfig.recentMessages);
  const toolSummaries = collector.getSummaries();
  const filesModified = collector.getFilesModified();
  const dedupedTasks = [...new Set(pendingTasks)].slice(0, 20);
  const sessionNotes: SessionNotes | undefined =
    reasoningHighlights.length > 0 || compactSummary
      ? {
          ...(reasoningHighlights.length > 0 ? { reasoning: reasoningHighlights } : {}),
          ...(compactSummary ? { compactSummary } : {}),
        }
      : undefined;

  const markdown = generateHandoffMarkdown(
    session,
    trimmed,
    filesModified,
    dedupedTasks,
    toolSummaries,
    sessionNotes,
    resolvedConfig,
    'inline',
  );

  return {
    session,
    recentMessages: trimmed,
    filesModified,
    pendingTasks: dedupedTasks,
    toolSummaries,
    sessionNotes,
    markdown,
  };
}
