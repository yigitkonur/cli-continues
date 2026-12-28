import * as fsp from 'node:fs/promises';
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
import { readJsonlFile, scanJsonlHead } from '../utils/jsonl.js';
import { generateHandoffMarkdown } from '../utils/markdown.js';
import { cleanSummary, extractRepoFromCwd, homeDir, trimMessages } from '../utils/parser-helpers.js';
import {
  fetchSummary,
  fileSummary,
  globSummary,
  grepSummary,
  mcpSummary,
  SummaryCollector,
  searchSummary,
  shellSummary,
  subagentSummary,
} from '../utils/tool-summarizer.js';

function getAgenttyThreadsDirs(): string[] {
  const dirs = new Set<string>();
  const explicitAgenttyThreads = process.env.AGENTTY_THREADS_DIR?.trim();
  const explicitXibeThreads = process.env.XIBE_THREADS_DIR?.trim();
  if (explicitAgenttyThreads) dirs.add(path.resolve(explicitAgenttyThreads));
  if (explicitXibeThreads) dirs.add(path.resolve(explicitXibeThreads));

  const explicitAgenttyHome = process.env.AGENTTY_HOME?.trim();
  dirs.add(
    path.join(explicitAgenttyHome ? path.resolve(explicitAgenttyHome) : path.join(homeDir(), '.agentty'), 'threads'),
  );

  const explicitXibeHome = process.env.XIBE_HOME?.trim();
  dirs.add(path.join(explicitXibeHome ? path.resolve(explicitXibeHome) : path.join(homeDir(), '.xibe'), 'threads'));

  return [...dirs];
}

interface AgenttyCompactionRecord {
  up_to_index?: number;
  summary?: string;
  created_at?: number | string;
}

interface AgenttyThreadMeta {
  id?: string;
  title?: string;
  workspace?: string;
  model?: string;
  created_at?: number | string;
  updated_at?: number | string;
  compactions?: AgenttyCompactionRecord[];
}

interface AgenttyToolCall {
  id?: string;
  name?: string;
  args?: Record<string, unknown> | string;
  output?: string;
  status?: string;
}

interface AgenttyMessage {
  role?: string;
  text?: string;
  content?: string;
  timestamp?: number | string;
  thinking?: string;
  reasoning_summary?: string;
  tool_calls?: AgenttyToolCall[];
}

interface AgenttyLegacyThread {
  id?: string;
  title?: string;
  workspace?: string;
  model?: string;
  created_at?: number | string;
  updated_at?: number | string;
  messages?: AgenttyMessage[];
  compactions?: AgenttyCompactionRecord[];
}

function parseTimestamp(value: number | string | undefined, fallbackMs: number): Date {
  if (typeof value === 'number' && Number.isFinite(value)) {
    // agentty stores epoch seconds in ThreadMeta/Message
    return new Date(value < 1e12 ? value * 1000 : value);
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return new Date(ms);
  }
  return new Date(fallbackMs);
}

async function readJsonSafe<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await fsp.readFile(filePath, 'utf-8');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function parseToolArgs(raw: Record<string, unknown> | string | undefined): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function recordAgenttyToolCall(collector: SummaryCollector, tc: AgenttyToolCall): void {
  const rawName = tc.name?.trim();
  if (!rawName) return;
  const lower = rawName.toLowerCase();
  const args = parseToolArgs(tc.args);
  const isError = typeof tc.status === 'string' && /error|fail|denied/iu.test(tc.status);

  switch (lower) {
    case 'bash':
    case 'shell':
    case 'exec':
    case 'run_command': {
      const cmd = String(args.command ?? args.cmd ?? '').trim();
      if (cmd) collector.add('shell', shellSummary(cmd, tc.output), { isError });
      break;
    }
    case 'read':
    case 'read_file':
    case 'view': {
      const fp = String(args.path ?? args.file_path ?? '').trim();
      if (fp) collector.add('read', fileSummary('read', fp), { filePath: fp, isError });
      break;
    }
    case 'write':
    case 'write_file':
    case 'create_file': {
      const fp = String(args.path ?? args.file_path ?? '').trim();
      if (fp) collector.add('write', fileSummary('write', fp), { filePath: fp, isWrite: true, isError });
      break;
    }
    case 'edit':
    case 'edit_file':
    case 'patch':
    case 'apply_patch': {
      const fp = String(args.path ?? args.file_path ?? '').trim();
      if (fp) collector.add('edit', fileSummary('edit', fp), { filePath: fp, isWrite: true, isError });
      break;
    }
    case 'grep':
    case 'search': {
      const pattern = String(args.pattern ?? args.query ?? '').trim();
      if (pattern) collector.add('grep', grepSummary(pattern), { isError });
      break;
    }
    case 'glob':
    case 'find_files': {
      const pattern = String(args.pattern ?? '').trim();
      if (pattern) collector.add('glob', globSummary(pattern), { isError });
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
    case 'task':
    case 'subagent': {
      const desc = String(args.description ?? args.prompt ?? '').trim();
      if (desc) collector.add('task', subagentSummary(desc.slice(0, 80)), { isError });
      break;
    }
    default: {
      collector.add('mcp', mcpSummary(rawName, JSON.stringify(args).slice(0, 80)), { isError });
      break;
    }
  }
}

export async function parseAgenttySessions(_options?: SessionParseOptions): Promise<UnifiedSession[]> {
  const sessions: UnifiedSession[] = [];
  const seenIds = new Set<string>();

  for (const threadsDir of getAgenttyThreadsDirs()) {
    let entries: string[];
    try {
      entries = await fsp.readdir(threadsDir);
    } catch {
      continue;
    }

    // Prefer <id>.jsonl + <id>.meta.json; fall back to legacy <id>.json
    const jsonlFiles = entries.filter((name) => name.endsWith('.jsonl'));
    for (const fileName of jsonlFiles) {
      const id = path.basename(fileName, '.jsonl');
      const jsonlPath = path.join(threadsDir, fileName);
      const metaPath = path.join(threadsDir, `${id}.meta.json`);
      try {
        const [stat, meta] = await Promise.all([fsp.stat(jsonlPath), readJsonSafe<AgenttyThreadMeta>(metaPath)]);
        let firstUserText = '';
        let hasConversation = false;
        await scanJsonlHead(jsonlPath, 20, (parsed) => {
          const msg = parsed as AgenttyMessage;
          const text = (msg.text ?? msg.content ?? '').trim();
          if (!text) return 'continue';
          if (msg.role === 'user' || msg.role === 'assistant') hasConversation = true;
          if (msg.role === 'user' && !firstUserText) firstUserText = text;
          return firstUserText ? 'stop' : 'continue';
        });
        if (!hasConversation && !meta?.title) continue;

        const cwd = meta?.workspace?.trim() ?? '';
        const summary = cleanSummary(meta?.title?.trim() || firstUserText) || undefined;
        seenIds.add(id);
        sessions.push({
          id: meta?.id?.trim() || id,
          source: 'agentty',
          cwd,
          repo: extractRepoFromCwd(cwd),
          summary,
          lines: 0,
          bytes: stat.size,
          createdAt: parseTimestamp(meta?.created_at, stat.birthtimeMs || stat.mtimeMs),
          updatedAt: parseTimestamp(meta?.updated_at, stat.mtimeMs),
          originalPath: jsonlPath,
          model: meta?.model,
        });
      } catch (err) {
        logger.debug('agentty: skipping unparseable jsonl thread', jsonlPath, err);
      }
    }

    const legacyFiles = entries.filter(
      (name) => name.endsWith('.json') && !name.endsWith('.meta.json') && name !== 'index.json',
    );
    for (const fileName of legacyFiles) {
      const id = path.basename(fileName, '.json');
      if (seenIds.has(id)) continue;
      const filePath = path.join(threadsDir, fileName);
      try {
        const [stat, data] = await Promise.all([fsp.stat(filePath), readJsonSafe<AgenttyLegacyThread>(filePath)]);
        const messages = Array.isArray(data?.messages) ? data.messages : [];
        if (messages.length === 0 && !data?.title) continue;

        const firstUser = messages.find((m) => m.role === 'user' && (m.text ?? m.content)?.trim());
        const cwd = data?.workspace?.trim() ?? '';
        const summary = cleanSummary(data?.title?.trim() || firstUser?.text || firstUser?.content || '') || undefined;
        seenIds.add(id);
        sessions.push({
          id: data?.id?.trim() || id,
          source: 'agentty',
          cwd,
          repo: extractRepoFromCwd(cwd),
          summary,
          lines: messages.length,
          bytes: stat.size,
          createdAt: parseTimestamp(data?.created_at, stat.birthtimeMs || stat.mtimeMs),
          updatedAt: parseTimestamp(data?.updated_at, stat.mtimeMs),
          originalPath: filePath,
          model: data?.model,
        });
      } catch (err) {
        logger.debug('agentty: skipping unparseable legacy thread', filePath, err);
      }
    }
  }

  return sessions.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
}

export async function extractAgenttyContext(
  session: UnifiedSession,
  config?: VerbosityConfig,
): Promise<SessionContext> {
  const resolvedConfig = config ?? getPreset('standard');
  const collector = new SummaryCollector(resolvedConfig);

  let messages: AgenttyMessage[] = [];
  let compactionRecords: AgenttyCompactionRecord[] | undefined;
  if (session.originalPath.endsWith('.jsonl')) {
    messages = await readJsonlFile<AgenttyMessage>(session.originalPath);
    const meta = await readJsonSafe<AgenttyThreadMeta>(session.originalPath.replace(/\.jsonl$/u, '.meta.json'));
    compactionRecords = meta?.compactions;
  } else {
    const legacy = await readJsonSafe<AgenttyLegacyThread>(session.originalPath);
    messages = Array.isArray(legacy?.messages) ? legacy.messages : [];
    compactionRecords = legacy?.compactions;
  }
  // Xibe keeps compaction wire-only in meta: the LATEST record's summary
  // replaces messages[0..up_to_index) on the provider request.
  const nativeCompaction = compactionRecords
    ?.filter((r) => typeof r.summary === 'string' && r.summary.trim())
    .at(-1)
    ?.summary?.trim();

  const recentMessages: ConversationMessage[] = [];
  const reasoningHighlights: string[] = [];
  let compactSummary: string | undefined;

  for (const msg of messages) {
    const role = msg.role === 'user' || msg.role === 'assistant' ? msg.role : undefined;
    const text = (msg.text ?? msg.content ?? '').trim();
    const timestamp =
      msg.timestamp !== undefined ? parseTimestamp(msg.timestamp, session.updatedAt.getTime()) : undefined;

    if (role === 'user' && /^\[Imported conversation summary\]\s*/i.test(text)) {
      compactSummary = text.replace(/^\[Imported conversation summary\]\s*/i, '').trim();
      continue;
    }

    const msgToolCalls: NonNullable<ConversationMessage['toolCalls']> = [];
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        recordAgenttyToolCall(collector, tc);
        if (tc.name?.trim()) {
          const isError = typeof tc.status === 'string' && /error|fail|denied/iu.test(tc.status);
          msgToolCalls.push({
            name: tc.name.trim(),
            ...(tc.id ? { id: tc.id } : {}),
            arguments: parseToolArgs(tc.args),
            ...(tc.output !== undefined ? { result: tc.output } : {}),
            ...(tc.status !== undefined ? { success: !isError } : {}),
          });
        }
      }
    }

    if (role && (text || msgToolCalls.length > 0)) {
      recentMessages.push({
        role,
        content: text,
        timestamp,
        ...(msgToolCalls.length > 0 ? { toolCalls: msgToolCalls } : {}),
      });
    }

    const reasoning = (msg.reasoning_summary ?? msg.thinking ?? '').trim();
    if (reasoning && reasoningHighlights.length < 10) {
      reasoningHighlights.push(reasoning);
    }
  }

  const trimmed = trimMessages(recentMessages, resolvedConfig.recentMessages);
  const toolSummaries = collector.getSummaries();
  const filesModified = collector.getFilesModified();
  compactSummary = nativeCompaction ?? compactSummary;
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
    [],
    toolSummaries,
    sessionNotes,
    resolvedConfig,
    'inline',
  );

  return {
    session,
    recentMessages: trimmed,
    filesModified,
    pendingTasks: [],
    toolSummaries,
    sessionNotes,
    markdown,
  };
}
