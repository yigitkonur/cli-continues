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

function getJcodeHome(): string {
  const configured = process.env.JCODE_HOME?.trim();
  return configured ? path.resolve(configured) : path.join(homeDir(), '.jcode');
}

interface JcodeContentBlock {
  type?: string;
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

interface JcodeMessage {
  id?: string;
  role?: string;
  display_role?: string;
  timestamp?: string;
  content?: string | JcodeContentBlock[];
}

interface JcodeSessionFile {
  id?: string;
  title?: string;
  created_at?: string;
  updated_at?: string;
  working_dir?: string;
  model?: string;
  messages?: JcodeMessage[];
}

interface JcodeTodoItem {
  content?: string;
  status?: string;
  priority?: string;
}

interface JcodePlanFile {
  title?: string;
  user_intention?: string;
}

interface JcodeMemoryEntry {
  content?: string;
  category?: string;
  source?: string;
  active?: boolean;
}

interface JcodeMemoryFile {
  memories?: Record<string, JcodeMemoryEntry>;
}

function isSystemText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.startsWith('<system-reminder>') || trimmed.startsWith('<permissions');
}

function extractWorkingDirFromMessages(messages: JcodeMessage[]): string {
  for (const msg of messages) {
    const blocks = Array.isArray(msg.content) ? msg.content : [];
    for (const block of blocks) {
      if (block.type === 'text' && typeof block.text === 'string') {
        const match = block.text.match(/^Working directory:\s*(.+)$/m);
        if (match?.[1]) return match[1].trim();
      }
    }
  }
  return '';
}

function extractTextFromMessage(msg: JcodeMessage): string {
  if (typeof msg.content === 'string') return msg.content.trim();
  if (!Array.isArray(msg.content)) return '';
  return msg.content
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string)
    .join('\n')
    .trim();
}

function extractToolResultText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = content
      .map((item) => {
        if (typeof item === 'string') return item;
        if (typeof item === 'object' && item !== null && typeof (item as { text?: unknown }).text === 'string') {
          return (item as { text: string }).text;
        }
        return '';
      })
      .filter(Boolean);
    return parts.length > 0 ? parts.join('\n') : undefined;
  }
  return undefined;
}

async function readJsonSafe<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await fsp.readFile(filePath, 'utf-8');
    return JSON.parse(raw) as T;
  } catch (err) {
    logger.debug('jcode: failed to read json', filePath, err);
    return null;
  }
}

export async function parseJcodeSessions(_options?: SessionParseOptions): Promise<UnifiedSession[]> {
  const root = getJcodeHome();
  const sessionsDir = path.join(root, 'sessions');

  let entries: string[];
  try {
    entries = await fsp.readdir(sessionsDir);
  } catch {
    return [];
  }

  const jsonFiles = entries.filter((name) => name.endsWith('.json') && !name.endsWith('.bak'));
  const sessions: UnifiedSession[] = [];

  for (const fileName of jsonFiles) {
    const filePath = path.join(sessionsDir, fileName);
    try {
      const [raw, stat] = await Promise.all([fsp.readFile(filePath, 'utf-8'), fsp.stat(filePath)]);
      const data = JSON.parse(raw) as JcodeSessionFile;
      const messages = Array.isArray(data.messages) ? data.messages : [];
      if (messages.length === 0 && !data.title) continue;

      const id = data.id?.trim() || path.basename(fileName, '.json');
      const cwd = data.working_dir?.trim() || extractWorkingDirFromMessages(messages);

      let firstUserText = '';
      for (const msg of messages) {
        if (msg.display_role === 'system' || msg.role !== 'user') continue;
        const text = extractTextFromMessage(msg);
        if (text && !isSystemText(text)) {
          firstUserText = text;
          break;
        }
      }

      const summary = cleanSummary(data.title?.trim() || firstUserText) || undefined;
      const createdAt = data.created_at ? new Date(data.created_at) : new Date(stat.birthtimeMs);
      const updatedAt = data.updated_at ? new Date(data.updated_at) : new Date(stat.mtimeMs);

      sessions.push({
        id,
        source: 'jcode',
        cwd,
        repo: extractRepoFromCwd(cwd),
        summary,
        lines: messages.length,
        bytes: stat.size,
        createdAt,
        updatedAt,
        originalPath: filePath,
        model: data.model,
      });
    } catch (err) {
      logger.debug('jcode: skipping unparseable session', filePath, err);
    }
  }

  return sessions.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
}

async function loadJcodeTodosAndPlan(
  root: string,
  sessionId: string,
): Promise<{ pendingTasks: string[]; planNotes: string[] }> {
  const todosDir = path.join(root, 'todos');
  const pendingTasks: string[] = [];
  const planNotes: string[] = [];

  const todos = await readJsonSafe<JcodeTodoItem[]>(path.join(todosDir, `${sessionId}.json`));
  if (Array.isArray(todos)) {
    for (const item of todos) {
      const content = item.content?.trim();
      const status = (item.status ?? '').toLowerCase();
      if (content && status !== 'completed' && status !== 'cancelled') {
        const prefix = status === 'in_progress' ? '[in progress] ' : '';
        pendingTasks.push(`${prefix}${content}`);
      }
    }
  }

  const goals = await readJsonSafe<JcodeTodoItem[]>(path.join(todosDir, `${sessionId}-goals.json`));
  if (Array.isArray(goals)) {
    for (const goal of goals) {
      const content = goal.content?.trim();
      const status = (goal.status ?? '').toLowerCase();
      if (content && status !== 'completed' && status !== 'cancelled') {
        pendingTasks.push(`[goal] ${content}`);
      }
    }
  }

  const plan = await readJsonSafe<JcodePlanFile>(path.join(todosDir, `${sessionId}-plan.json`));
  if (plan?.user_intention?.trim()) {
    const label = plan.title?.trim() ? `${plan.title.trim()}: ` : '';
    planNotes.push(`${label}${plan.user_intention.trim()}`);
  } else if (plan?.title?.trim()) {
    planNotes.push(plan.title.trim());
  }

  return { pendingTasks, planNotes };
}

async function loadJcodeMemories(root: string, sessionId: string): Promise<string[]> {
  const memoryDir = path.join(root, 'memory');
  const candidateFiles: string[] = [path.join(memoryDir, 'global.json')];

  try {
    const projectDir = path.join(memoryDir, 'projects');
    const files = await fsp.readdir(projectDir);
    for (const f of files) {
      if (f.endsWith('.json') && !f.endsWith('.bak')) {
        candidateFiles.push(path.join(projectDir, f));
      }
    }
  } catch {
    // memory/projects may not exist
  }

  const memories: string[] = [];
  for (const file of candidateFiles) {
    const data = await readJsonSafe<JcodeMemoryFile>(file);
    if (!data?.memories) continue;
    for (const entry of Object.values(data.memories)) {
      if (entry.active === false) continue;
      if (entry.source !== sessionId) continue;
      const content = entry.content?.trim();
      if (!content) continue;
      const cat = entry.category?.trim();
      memories.push(cat ? `[${cat}] ${content}` : content);
      if (memories.length >= 10) return memories;
    }
  }

  return memories;
}

export async function extractJcodeContext(session: UnifiedSession, config?: VerbosityConfig): Promise<SessionContext> {
  const resolvedConfig = config ?? getPreset('standard');
  const collector = new SummaryCollector(resolvedConfig);
  const root = getJcodeHome();

  const data = await readJsonSafe<JcodeSessionFile>(session.originalPath);
  const messages = Array.isArray(data?.messages) ? data.messages : [];

  // Map tool_use_id -> tool_result for error & stdoutTail enrichment
  const toolResults = new Map<string, { isError: boolean; text?: string }>();
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block.type === 'tool_result' && block.tool_use_id) {
        toolResults.set(block.tool_use_id, {
          isError: Boolean(block.is_error),
          text: extractToolResultText(block.content),
        });
      }
    }
  }

  const recentMessages: ConversationMessage[] = [];
  const reasoningHighlights: string[] = [];

  for (const msg of messages) {
    if (msg.display_role === 'system') continue;
    const role = msg.role === 'user' || msg.role === 'assistant' ? msg.role : undefined;
    if (!role) continue;

    const timestamp = msg.timestamp ? new Date(msg.timestamp) : undefined;
    const text = extractTextFromMessage(msg);
    const msgToolCalls: NonNullable<ConversationMessage['toolCalls']> = [];

    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block.type === 'reasoning' && typeof block.text === 'string' && block.text.trim()) {
          if (reasoningHighlights.length < 10) {
            reasoningHighlights.push(block.text.trim());
          }
        } else if (block.type === 'tool_use' && block.name) {
          const input = block.input ?? {};
          const result = block.id ? toolResults.get(block.id) : undefined;
          const isError = result?.isError;
          msgToolCalls.push({
            name: block.name,
            ...(block.id ? { id: block.id } : {}),
            arguments: input,
            ...(result?.text !== undefined ? { result: result.text } : {}),
            ...(result ? { success: !result.isError } : {}),
          });
          const toolLower = block.name.toLowerCase();

          switch (toolLower) {
            case 'bash':
            case 'shell':
            case 'run_command': {
              const cmd = String(input.command ?? input.cmd ?? '').trim();
              if (cmd) collector.add('shell', shellSummary(cmd), { isError });
              break;
            }
            case 'read':
            case 'read_file': {
              const fp = String(input.file_path ?? input.path ?? '').trim();
              if (fp) collector.add('read', fileSummary('read', fp), { filePath: fp, isError });
              break;
            }
            case 'write':
            case 'write_file': {
              const fp = String(input.file_path ?? input.path ?? '').trim();
              if (fp) collector.add('write', fileSummary('write', fp), { filePath: fp, isWrite: true, isError });
              break;
            }
            case 'edit':
            case 'edit_file':
            case 'patch': {
              const fp = String(input.file_path ?? input.path ?? '').trim();
              if (fp) collector.add('edit', fileSummary('edit', fp), { filePath: fp, isWrite: true, isError });
              break;
            }
            case 'grep': {
              const pattern = String(input.pattern ?? input.query ?? '').trim();
              const sp = String(input.path ?? '').trim();
              if (pattern) collector.add('grep', grepSummary(pattern, sp || undefined), { isError });
              break;
            }
            case 'glob': {
              const pattern = String(input.pattern ?? '').trim();
              if (pattern) collector.add('glob', globSummary(pattern), { isError });
              break;
            }
            case 'web_search': {
              const query = String(input.query ?? '').trim();
              if (query) collector.add('search', searchSummary(query), { isError });
              break;
            }
            case 'web_fetch': {
              const url = String(input.url ?? '').trim();
              if (url) collector.add('fetch', fetchSummary(url), { isError });
              break;
            }
            case 'task':
            case 'subagent': {
              const desc = String(input.description ?? input.prompt ?? '').trim();
              if (desc) collector.add('task', subagentSummary(desc.slice(0, 80)), { isError });
              break;
            }
            default: {
              collector.add('mcp', mcpSummary(block.name, JSON.stringify(input).slice(0, 80)), { isError });
              break;
            }
          }
        }
      }
    }

    const cleanText = text && !isSystemText(text) ? text : '';
    if (cleanText || msgToolCalls.length > 0) {
      recentMessages.push({
        role,
        content: cleanText,
        timestamp,
        ...(msgToolCalls.length > 0 ? { toolCalls: msgToolCalls } : {}),
      });
    }
  }

  const [{ pendingTasks, planNotes }, memories] = await Promise.all([
    loadJcodeTodosAndPlan(root, session.id),
    loadJcodeMemories(root, session.id),
  ]);

  const allReasoning = [...memories, ...reasoningHighlights].slice(0, 10);
  const compactSummary = planNotes.length > 0 ? planNotes.join('\n') : undefined;
  const sessionNotes: SessionNotes | undefined =
    allReasoning.length > 0 || compactSummary
      ? {
          reasoning: allReasoning.length > 0 ? allReasoning : undefined,
          compactSummary,
          sourceMetadata: memories.length > 0 ? { memories } : undefined,
        }
      : undefined;

  const trimmed = trimMessages(recentMessages, resolvedConfig.recentMessages);
  const toolSummaries = collector.getSummaries();
  const filesModified = collector.getFilesModified();

  const markdown = generateHandoffMarkdown(
    session,
    trimmed,
    filesModified,
    pendingTasks,
    toolSummaries,
    sessionNotes,
    resolvedConfig,
    'inline',
  );

  return {
    session,
    recentMessages: trimmed,
    filesModified,
    pendingTasks,
    toolSummaries,
    sessionNotes,
    markdown,
  };
}
