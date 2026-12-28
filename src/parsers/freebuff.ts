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

function getManicodeHome(): string {
  const configured = process.env.MANICODE_HOME?.trim() || process.env.FREEBUFF_HOME?.trim();
  return configured ? path.resolve(configured) : path.join(homeDir(), '.config', 'manicode');
}

interface FreebuffChatMeta {
  messageCount?: number;
  firstPrompt?: string;
  messagesSize?: number;
  messagesMtimeMs?: number;
}

interface FreebuffRunState {
  sessionState?: {
    fileContext?: {
      projectRoot?: string;
      cwd?: string;
    };
    mainAgentState?: {
      compactionSummary?: {
        id?: string;
        text?: string;
        coveredMessages?: number;
        anchor?: string;
        contextTokens?: number;
        createdAt?: number;
      };
    };
  };
}

interface FreebuffBlock {
  type?: string;
  text?: string;
  content?: string;
  toolName?: string;
  toolCallId?: string;
  input?: Record<string, unknown>;
  output?: unknown;
  isError?: boolean;
}

interface FreebuffMessage {
  id?: string;
  variant?: string;
  role?: string;
  content?: string;
  blocks?: FreebuffBlock[];
}

async function readJsonSafe<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await fsp.readFile(filePath, 'utf-8');
    return JSON.parse(raw) as T;
  } catch (err) {
    logger.debug('freebuff: failed to read json', filePath, err);
    return null;
  }
}

async function readTextSafe(filePath: string): Promise<string> {
  try {
    return (await fsp.readFile(filePath, 'utf-8')).trim();
  } catch {
    return '';
  }
}

function recordFreebuffToolCall(
  collector: SummaryCollector,
  toolName: string,
  input: Record<string, unknown>,
  pendingTasks: string[],
): void {
  const lower = toolName.toLowerCase();
  switch (lower) {
    case 'run_terminal_command':
    case 'bash':
    case 'shell': {
      const cmd = String(input.command ?? input.cmd ?? '').trim();
      if (cmd) collector.add('shell', shellSummary(cmd));
      break;
    }
    case 'read_files':
    case 'read_file':
    case 'read': {
      const paths = Array.isArray(input.paths)
        ? input.paths.map(String)
        : [String(input.file_path ?? input.path ?? '').trim()].filter(Boolean);
      for (const fp of paths) {
        collector.add('read', fileSummary('read', fp), { filePath: fp });
      }
      break;
    }
    case 'write_file':
    case 'create_file': {
      const fp = String(input.path ?? input.file_path ?? '').trim();
      if (fp) collector.add('write', fileSummary('write', fp), { filePath: fp, isWrite: true });
      break;
    }
    case 'str_replace':
    case 'edit_file': {
      const fp = String(input.path ?? input.file_path ?? '').trim();
      if (fp) collector.add('edit', fileSummary('edit', fp), { filePath: fp, isWrite: true });
      break;
    }
    case 'code_search':
    case 'grep': {
      const pattern = String(input.pattern ?? input.query ?? '').trim();
      if (pattern) collector.add('grep', grepSummary(pattern));
      break;
    }
    case 'find_files':
    case 'glob': {
      const pattern = String(input.pattern ?? input.glob ?? '').trim();
      if (pattern) collector.add('glob', globSummary(pattern));
      break;
    }
    case 'web_search': {
      const query = String(input.query ?? '').trim();
      if (query) collector.add('search', searchSummary(query));
      break;
    }
    case 'read_docs':
    case 'web_fetch': {
      const url = String(input.url ?? input.libraryTitle ?? '').trim();
      if (url) collector.add('fetch', fetchSummary(url));
      break;
    }
    case 'spawn_agents':
    case 'task': {
      const prompt = String(input.prompt ?? input.description ?? '').trim();
      if (prompt) collector.add('task', subagentSummary(prompt.slice(0, 80)));
      break;
    }
    case 'write_todos':
    case 'todo_write': {
      const todos = Array.isArray(input.todos) ? input.todos : [];
      for (const item of todos) {
        if (typeof item === 'object' && item !== null) {
          const rec = item as Record<string, unknown>;
          const content = String(rec.content ?? rec.title ?? rec.task ?? '').trim();
          const status = String(rec.status ?? '').toLowerCase();
          if (content && status !== 'completed' && status !== 'cancelled') {
            pendingTasks.push(content);
          }
        }
      }
      break;
    }
    default: {
      collector.add('mcp', mcpSummary(toolName, JSON.stringify(input).slice(0, 80)));
      break;
    }
  }
}

export async function parseFreebuffSessions(_options?: SessionParseOptions): Promise<UnifiedSession[]> {
  const projectsDir = path.join(getManicodeHome(), 'projects');

  let projectDirs: string[];
  try {
    const entries = await fsp.readdir(projectsDir, { withFileTypes: true });
    projectDirs = entries.filter((e) => e.isDirectory()).map((e) => path.join(projectsDir, e.name));
  } catch {
    return [];
  }

  const sessions: UnifiedSession[] = [];

  for (const projectDir of projectDirs) {
    const chatsDir = path.join(projectDir, 'chats');
    let chatEntries: string[];
    try {
      const entries = await fsp.readdir(chatsDir, { withFileTypes: true });
      chatEntries = entries.filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      continue;
    }

    for (const chatId of chatEntries) {
      const chatDir = path.join(chatsDir, chatId);
      const messagesPath = path.join(chatDir, 'chat-messages.json');
      try {
        const msgStat = await fsp.stat(messagesPath);
        const [meta, title, runState] = await Promise.all([
          readJsonSafe<FreebuffChatMeta>(path.join(chatDir, 'chat-meta.json')),
          readTextSafe(path.join(chatDir, 'chat-title.txt')),
          readJsonSafe<FreebuffRunState>(path.join(chatDir, 'run-state.json')),
        ]);

        const cwd =
          runState?.sessionState?.fileContext?.cwd?.trim() ||
          runState?.sessionState?.fileContext?.projectRoot?.trim() ||
          '';

        const summary = cleanSummary(title || meta?.firstPrompt || '') || undefined;
        const createdAt = new Date(msgStat.birthtimeMs || msgStat.mtimeMs);
        const updatedAt = new Date(meta?.messagesMtimeMs ?? msgStat.mtimeMs);

        sessions.push({
          id: chatId,
          source: 'freebuff',
          cwd,
          repo: extractRepoFromCwd(cwd),
          summary,
          lines: meta?.messageCount ?? 0,
          bytes: meta?.messagesSize ?? msgStat.size,
          createdAt,
          updatedAt,
          originalPath: chatDir,
        });
      } catch (err) {
        logger.debug('freebuff: skipping chat without chat-messages.json', chatDir, err);
      }
    }
  }

  return sessions.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
}

export async function extractFreebuffContext(
  session: UnifiedSession,
  config?: VerbosityConfig,
): Promise<SessionContext> {
  const resolvedConfig = config ?? getPreset('standard');
  const collector = new SummaryCollector(resolvedConfig);

  const messagesPath = path.join(session.originalPath, 'chat-messages.json');
  const [messages, runState] = await Promise.all([
    readJsonSafe<FreebuffMessage[]>(messagesPath),
    readJsonSafe<FreebuffRunState>(path.join(session.originalPath, 'run-state.json')),
  ]);
  const msgList = messages ?? [];

  const recentMessages: ConversationMessage[] = [];
  const pendingTasks: string[] = [];
  const reasoningHighlights: string[] = [];
  // Native compaction lives in run-state.json mainAgentState.compactionSummary
  // (ConversationSummary), staged until the runtime applies it on next request.
  let compactSummary = runState?.sessionState?.mainAgentState?.compactionSummary?.text?.trim() || undefined;

  for (const msg of msgList) {
    const role: 'user' | 'assistant' | undefined =
      msg.variant === 'user' || msg.role === 'user'
        ? 'user'
        : msg.variant === 'ai' || msg.role === 'assistant'
          ? 'assistant'
          : undefined;
    if (!role) continue;

    const textParts: string[] = [];
    const msgToolCalls: NonNullable<ConversationMessage['toolCalls']> = [];
    if (typeof msg.content === 'string' && msg.content.trim()) {
      textParts.push(msg.content.trim());
    }

    if (Array.isArray(msg.blocks)) {
      for (const block of msg.blocks) {
        if (block.type === 'text' && typeof block.content === 'string' && block.content.trim()) {
          textParts.push(block.content.trim());
        } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          textParts.push(block.text.trim());
        } else if (
          (block.type === 'thinking' || block.type === 'reasoning') &&
          typeof (block.content ?? block.text) === 'string'
        ) {
          const r = String(block.content ?? block.text).trim();
          if (r && reasoningHighlights.length < 10) {
            reasoningHighlights.push(r);
          }
        } else if ((block.type === 'tool-call' || block.type === 'tool') && block.toolName) {
          const outputStr =
            typeof block.output === 'string'
              ? block.output
              : block.output !== undefined
                ? JSON.stringify(block.output)
                : undefined;
          msgToolCalls.push({
            name: block.toolName,
            ...(block.toolCallId ? { id: block.toolCallId } : {}),
            arguments: block.input ?? {},
            ...(outputStr !== undefined ? { result: outputStr } : {}),
            ...(block.isError !== undefined ? { success: !block.isError } : {}),
          });
          recordFreebuffToolCall(collector, block.toolName, block.input ?? {}, pendingTasks);
        }
      }
    }

    const combinedText = textParts.join('\n').trim();
    if (role === 'user' && /^\[Imported conversation summary\]\s*/i.test(combinedText)) {
      compactSummary = combinedText.replace(/^\[Imported conversation summary\]\s*/i, '').trim();
      continue;
    }
    if ((combinedText && !combinedText.startsWith('<system-reminder>')) || msgToolCalls.length > 0) {
      recentMessages.push({
        role,
        content: combinedText && !combinedText.startsWith('<system-reminder>') ? combinedText : '',
        ...(msgToolCalls.length > 0 ? { toolCalls: msgToolCalls } : {}),
      });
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
