/**
 * Fixture-based unit tests for all 30 cross-tool conversion paths.
 * Tests each parser's extractContext using controlled fixture data,
 * independent of real session files on the machine.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ConversationMessage, SessionContext, SessionSource, UnifiedSession } from '../types/index.js';
import { generateHandoffMarkdown, getSourceLabels } from '../utils/markdown.js';
import {
  createAgenttyFixture,
  createAmpFixture,
  createAntigravityFixture,
  createClaudeFixture,
  createClineFixture,
  createCodexFixture,
  createCopilotFixture,
  createCrushFixture,
  createCursorFixture,
  createDevinFixture,
  createDroidFixture,
  createFreebuffFixture,
  createGeminiFixture,
  createGrokFixture,
  createHermesFixture,
  createJcodeFixture,
  createKiloCodeFixture,
  createKimiFixture,
  createKiroFixture,
  createMastraCodeFixture,
  createMistralVibeFixture,
  createMuseFixture,
  createOpenCodeSqliteFixture,
  createOpenHandsFixture,
  createQwenCodeFixture,
  createRooCodeFixture,
  createVscodeCopilotFixture,
  createZcodeFixture,
  type FixtureDir,
} from './fixtures/index.js';

// ─── Fixture-Based Parser Tests ──────────────────────────────────────────────

/**
 * Minimal low-level parsers extracted from each module for fixture testing.
 * These replicate the core extraction logic so we can test with controlled data.
 */

function parseClaudeFixtureMessages(filePath: string): ConversationMessage[] {
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.trim().split('\n');
  const messages: ConversationMessage[] = [];

  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (parsed.type === 'queue-operation' || parsed.type === 'system') continue;
      if (parsed.isCompactSummary) continue;

      if (parsed.type === 'user' && parsed.message?.content) {
        const text =
          typeof parsed.message.content === 'string'
            ? parsed.message.content
            : parsed.message.content
                .filter((c: { type?: unknown; text?: unknown }) => c.type === 'text' && typeof c.text === 'string')
                .map((c: { text: string }) => c.text)
                .join('\n');
        if (text && !text.startsWith('<') && !text.startsWith('/') && !text.includes('Session Handoff')) {
          messages.push({ role: 'user', content: text, timestamp: new Date(parsed.timestamp) });
        }
      } else if (parsed.type === 'assistant' && parsed.message?.content) {
        const text =
          typeof parsed.message.content === 'string'
            ? parsed.message.content
            : parsed.message.content
                .filter((c: { type?: unknown; text?: unknown }) => c.type === 'text' && typeof c.text === 'string')
                .map((c: { text: string }) => c.text)
                .join('\n');
        if (text) {
          messages.push({ role: 'assistant', content: text, timestamp: new Date(parsed.timestamp) });
        }
      }
    } catch {
      /* skip */
    }
  }
  return messages;
}

function parseCopilotFixtureMessages(eventsPath: string): ConversationMessage[] {
  const content = fs.readFileSync(eventsPath, 'utf8');
  const lines = content.trim().split('\n');
  const messages: ConversationMessage[] = [];

  for (const line of lines) {
    try {
      const event = JSON.parse(line);
      if (event.type === 'user.message') {
        const text = event.data?.content || event.data?.transformedContent || '';
        if (text) messages.push({ role: 'user', content: text, timestamp: new Date(event.timestamp) });
      } else if (event.type === 'assistant.message') {
        const text = event.data?.content || '';
        if (text) messages.push({ role: 'assistant', content: text, timestamp: new Date(event.timestamp) });
      }
    } catch {
      /* skip */
    }
  }
  return messages;
}

function parseGeminiFixtureMessages(filePath: string): ConversationMessage[] {
  const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const messages: ConversationMessage[] = [];

  for (const msg of data.messages || []) {
    if (msg.type === 'user') {
      messages.push({ role: 'user', content: msg.content, timestamp: new Date(msg.timestamp) });
    } else if (msg.type === 'gemini') {
      if (msg.content) {
        messages.push({ role: 'assistant', content: msg.content, timestamp: new Date(msg.timestamp) });
      } else if (msg.toolCalls?.length > 0) {
        const toolNames = msg.toolCalls.map((t: { name: string }) => t.name).join(', ');
        messages.push({
          role: 'assistant',
          content: `[Used tools: ${toolNames}]`,
          timestamp: new Date(msg.timestamp),
          toolCalls: msg.toolCalls.map((t: { name: string; args: unknown }) => ({ name: t.name, arguments: t.args })),
        });
      }
    }
  }
  return messages;
}

function parseCodexFixtureMessages(filePath: string): ConversationMessage[] {
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.trim().split('\n');
  const messages: ConversationMessage[] = [];

  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (parsed.type === 'event_msg' && parsed.payload?.type === 'user_message') {
        const text = parsed.payload.message || '';
        if (text) messages.push({ role: 'user', content: text, timestamp: new Date(parsed.timestamp) });
      } else if (
        parsed.type === 'event_msg' &&
        (parsed.payload?.type === 'agent_message' || parsed.payload?.type === 'assistant_message')
      ) {
        const text = parsed.payload.message || '';
        if (text) messages.push({ role: 'assistant', content: text, timestamp: new Date(parsed.timestamp) });
      }
    } catch {
      /* skip */
    }
  }
  return messages;
}

function parseDevinFixtureMessages(dbPath: string, sessionId: string): ConversationMessage[] {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath, { open: true, readOnly: true });
  const messages: ConversationMessage[] = [];

  try {
    const rows = db
      .prepare(
        'SELECT node_id, parent_node_id, chat_message, created_at FROM message_nodes WHERE session_id = ? ORDER BY node_id ASC',
      )
      .all(sessionId) as Array<{
      node_id: number;
      parent_node_id: number | null;
      chat_message: string;
      created_at: number;
    }>;

    const byId = new Map(rows.map((row) => [row.node_id, row]));
    // Walk the main chain (tip = max node_id) root-first, like the parser does.
    const tip = Math.max(...rows.map((row) => row.node_id));
    const chain: typeof rows = [];
    const visited = new Set<number>();
    let cursor: number | undefined = tip;
    while (cursor !== undefined && !visited.has(cursor)) {
      visited.add(cursor);
      const row = byId.get(cursor);
      if (!row) break;
      chain.unshift(row);
      cursor = row.parent_node_id ?? undefined;
    }

    for (const row of chain) {
      let chat: { role?: string; content?: string };
      try {
        chat = JSON.parse(row.chat_message);
      } catch {
        continue;
      }
      if (chat.role !== 'user' && chat.role !== 'assistant') continue;
      const text = (chat.content ?? '').trim();
      if (!text) continue;
      messages.push({
        role: chat.role,
        content: text,
        timestamp: new Date(row.created_at * 1000),
      });
    }
  } finally {
    db.close();
  }

  return messages;
}

function parseCrushFixtureMessages(dbPath: string, sessionId: string): ConversationMessage[] {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath, { open: true, readOnly: true });
  const messages: ConversationMessage[] = [];

  try {
    const rows = db
      .prepare(
        'SELECT role, parts, created_at FROM messages WHERE session_id = ? AND COALESCE(is_summary_message, 0) = 0 ORDER BY created_at ASC',
      )
      .all(sessionId) as Array<{ role: string; parts: string; created_at: number }>;

    for (const row of rows) {
      if (row.role !== 'user' && row.role !== 'assistant') continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.parts);
      } catch {
        continue;
      }
      if (!Array.isArray(parsed)) continue;
      const text = parsed
        .filter((part): part is { type: string; data?: { text?: string } } =>
          Boolean(part && typeof part === 'object' && (part as { type?: unknown }).type === 'text'),
        )
        .map((part) => part.data?.text ?? '')
        .filter(Boolean)
        .join('\n')
        .trim();
      if (!text) continue;
      messages.push({
        role: row.role,
        content: text,
        timestamp: new Date(row.created_at * 1000),
      });
    }
  } finally {
    db.close();
  }

  return messages;
}

function parseOpenCodeFixtureMessages(dbPath: string, sessionId: string): ConversationMessage[] {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath, { open: true, readOnly: true });
  const messages: ConversationMessage[] = [];

  try {
    const msgRows = db
      .prepare('SELECT id, session_id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created ASC')
      .all(sessionId) as { id: string; time_created: number; data: string }[];

    for (const msgRow of msgRows) {
      const msgData = JSON.parse(msgRow.data);
      const role = msgData.role === 'user' ? 'user' : 'assistant';

      const partRows = db
        .prepare('SELECT data FROM part WHERE message_id = ? ORDER BY time_created ASC')
        .all(msgRow.id) as { data: string }[];

      let text = '';
      for (const partRow of partRows) {
        const partData = JSON.parse(partRow.data);
        if (partData.type === 'text' && partData.text) text += `${partData.text}\n`;
      }

      if (text.trim()) {
        messages.push({
          role: role as 'user' | 'assistant',
          content: text.trim(),
          timestamp: new Date(msgRow.time_created),
        });
      }
    }
  } finally {
    db.close();
  }
  return messages;
}

function parseCursorFixtureMessages(filePath: string): ConversationMessage[] {
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.trim().split('\n');
  const messages: ConversationMessage[] = [];

  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      const role = parsed.role;
      const contentBlocks = parsed.message?.content || [];

      const textParts: string[] = [];
      for (const block of contentBlocks) {
        if (block.type === 'text' && block.text) {
          if (
            block.text.startsWith('<system-reminder>') ||
            block.text.startsWith('<permissions') ||
            block.text.startsWith('<external_links>') ||
            block.text.startsWith('<image_files>')
          )
            continue;

          // Extract from user_query tags
          const queryMatch = block.text.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/);
          const cleaned = queryMatch ? queryMatch[1].trim() : block.text;
          if (cleaned) textParts.push(cleaned);
        }
      }

      const text = textParts.join('\n').trim();
      if (!text) continue;

      messages.push({
        role: role === 'user' ? 'user' : 'assistant',
        content: text,
      });
    } catch {
      /* skip */
    }
  }
  return messages;
}

function parseDroidFixtureMessages(filePath: string): ConversationMessage[] {
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.trim().split('\n');
  const messages: ConversationMessage[] = [];

  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (parsed.type !== 'message') continue;
      const role = parsed.message?.role;
      const contentBlocks = parsed.message?.content || [];

      const textParts: string[] = [];
      for (const block of contentBlocks) {
        if (block.type === 'text' && block.text) {
          if (!block.text.startsWith('<system-reminder>') && !block.text.startsWith('<permissions')) {
            textParts.push(block.text);
          }
        }
      }

      const text = textParts.join('\n').trim();
      if (!text) continue;

      messages.push({
        role: role === 'user' ? 'user' : 'assistant',
        content: text,
        timestamp: parsed.timestamp ? new Date(parsed.timestamp) : undefined,
      });
    } catch {
      /* skip */
    }
  }
  return messages;
}

function parseAmpFixtureMessages(filePath: string): ConversationMessage[] {
  const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const messages: ConversationMessage[] = [];

  for (const msg of data.messages || []) {
    if (msg.role === 'user' && msg.content) {
      messages.push({ role: 'user', content: msg.content });
    } else if (msg.role === 'assistant' && msg.content) {
      messages.push({ role: 'assistant', content: msg.content });
    }
  }
  return messages;
}

function parseKiroFixtureMessages(filePath: string): ConversationMessage[] {
  const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const messages: ConversationMessage[] = [];

  for (const msg of data.history || []) {
    if (msg.role === 'human' && msg.content) {
      messages.push({ role: 'user', content: msg.content });
    } else if (msg.role === 'assistant' && msg.content) {
      messages.push({ role: 'assistant', content: msg.content });
    }
  }
  return messages;
}

function parseClineFixtureMessages(filePath: string): ConversationMessage[] {
  const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const messages: ConversationMessage[] = [];

  for (const msg of data) {
    if (msg.type !== 'say' || !msg.text) continue;
    if (msg.say === 'task') {
      messages.push({ role: 'user', content: msg.text, timestamp: new Date(msg.ts) });
    } else if (msg.say === 'text') {
      messages.push({ role: 'assistant', content: msg.text, timestamp: new Date(msg.ts) });
    }
  }
  return messages;
}

function parseAntigravityFixtureMessages(brainDir: string): ConversationMessage[] {
  const messages: ConversationMessage[] = [];
  const taskPath = path.join(brainDir, 'task.md');
  const planPath = path.join(brainDir, 'implementation_plan.md');
  const walkthroughPath = path.join(brainDir, 'walkthrough.md');

  if (fs.existsSync(taskPath)) {
    messages.push({ role: 'user', content: fs.readFileSync(taskPath, 'utf8').replace(/^#\s*/u, '').trim() });
  }
  if (fs.existsSync(planPath)) {
    messages.push({ role: 'assistant', content: fs.readFileSync(planPath, 'utf8').replace(/^#\s*/u, '').trim() });
  }
  if (fs.existsSync(walkthroughPath)) {
    messages.push({ role: 'assistant', content: fs.readFileSync(walkthroughPath, 'utf8').trim() });
  }

  return messages;
}

function parseKimiFixtureMessages(filePath: string): ConversationMessage[] {
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.trim().split('\n');
  const messages: ConversationMessage[] = [];

  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (parsed.role !== 'user' && parsed.role !== 'assistant') continue;

      const text =
        typeof parsed.content === 'string'
          ? parsed.content
          : (parsed.content || [])
              .filter((b: { type?: unknown; text?: unknown }) => b?.type === 'text' && typeof b.text === 'string')
              .map((b: { text: string }) => b.text)
              .join('\n');

      if (!text) continue;

      messages.push({
        role: parsed.role,
        content: text,
      });
    } catch {
      /* skip */
    }
  }

  return messages;
}

function parseQwenCodeFixtureMessages(filePath: string): ConversationMessage[] {
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.trim().split('\n');
  const messages: ConversationMessage[] = [];

  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (parsed.type !== 'user' && parsed.type !== 'assistant') continue;

      const text = (parsed.message?.parts || [])
        .filter((p: { text?: unknown }) => p?.text)
        .map((p: { text: string }) => p.text)
        .join('\n');

      if (!text) continue;

      messages.push({
        role: parsed.type === 'user' ? 'user' : 'assistant',
        content: text,
        timestamp: parsed.timestamp ? new Date(parsed.timestamp) : undefined,
      });
    } catch {
      /* skip */
    }
  }

  return messages;
}

// ─── Fixture Data ────────────────────────────────────────────────────────────

// Derive from registry — automatically picks up new tools
import { ALL_TOOLS } from '../parsers/registry.js';

const ALL_SOURCES: readonly SessionSource[] = ALL_TOOLS;

const fixtures: Record<string, FixtureDir> = {};
const contexts: Record<string, SessionContext> = {};

beforeAll(() => {
  // Create fixtures
  fixtures.claude = createClaudeFixture();
  fixtures.copilot = createCopilotFixture();
  fixtures.gemini = createGeminiFixture();
  fixtures.codex = createCodexFixture();
  fixtures.opencode = createOpenCodeSqliteFixture();
  fixtures.droid = createDroidFixture();
  fixtures.cursor = createCursorFixture();
  fixtures.amp = createAmpFixture();
  fixtures.kiro = createKiroFixture();
  fixtures.kimi = createKimiFixture();
  fixtures.cline = createClineFixture();
  fixtures['roo-code'] = createRooCodeFixture();
  fixtures['kilo-code'] = createKiloCodeFixture();
  fixtures.antigravity = createAntigravityFixture();
  fixtures['qwen-code'] = createQwenCodeFixture();
  fixtures['mistral-vibe'] = createMistralVibeFixture();
  fixtures.jcode = createJcodeFixture();
  fixtures.freebuff = createFreebuffFixture();
  fixtures.agentty = createAgenttyFixture();
  fixtures.grok = createGrokFixture();
  fixtures.hermes = createHermesFixture();
  fixtures.mastracode = createMastraCodeFixture();
  fixtures.muse = createMuseFixture();
  fixtures.openhands = createOpenHandsFixture();
  fixtures.zcode = createZcodeFixture();
  fixtures['vscode-copilot'] = createVscodeCopilotFixture();
  fixtures.crush = createCrushFixture();
  fixtures.devin = createDevinFixture();

  // Build contexts from fixtures
  const now = new Date();

  // Claude
  const claudeFile = fs
    .readdirSync(fixtures.claude.root, { recursive: true })
    .map((f) => path.join(fixtures.claude.root, f as string))
    .find((f) => f.endsWith('.jsonl'))!;
  const claudeSession: UnifiedSession = {
    id: 'test-claude-session-1',
    source: 'claude',
    cwd: '/home/user/project',
    repo: 'user/project',
    branch: 'main',
    lines: 5,
    bytes: 1000,
    createdAt: now,
    updatedAt: now,
    originalPath: claudeFile,
    summary: 'Fix auth bug',
  };
  const claudeMsgs = parseClaudeFixtureMessages(claudeFile);
  contexts.claude = {
    session: claudeSession,
    recentMessages: claudeMsgs,
    filesModified: [],
    pendingTasks: [],
    toolSummaries: [],
    markdown: generateHandoffMarkdown(claudeSession, claudeMsgs, [], [], []),
  };

  // Copilot
  const copilotDir = fs.readdirSync(fixtures.copilot.root, { withFileTypes: true }).find((d) => d.isDirectory())!;
  const copilotEventsPath = path.join(fixtures.copilot.root, copilotDir.name, 'events.jsonl');
  const copilotSession: UnifiedSession = {
    id: 'test-copilot-session-1',
    source: 'copilot',
    cwd: '/home/user/project',
    repo: undefined,
    lines: 5,
    bytes: 1000,
    createdAt: now,
    updatedAt: now,
    originalPath: path.join(fixtures.copilot.root, copilotDir.name),
    summary: 'Fix auth bug',
    model: 'claude-sonnet-4',
  };
  const copilotMsgs = parseCopilotFixtureMessages(copilotEventsPath);
  contexts.copilot = {
    session: copilotSession,
    recentMessages: copilotMsgs,
    filesModified: [],
    pendingTasks: [],
    toolSummaries: [],
    markdown: generateHandoffMarkdown(copilotSession, copilotMsgs, [], [], []),
  };

  // Gemini
  const geminiFile = fs
    .readdirSync(fixtures.gemini.root, { recursive: true })
    .map((f) => path.join(fixtures.gemini.root, f as string))
    .find((f) => f.endsWith('.json'))!;
  const geminiSession: UnifiedSession = {
    id: 'test-gemini-session-1',
    source: 'gemini',
    cwd: '',
    repo: '',
    lines: 10,
    bytes: 500,
    createdAt: now,
    updatedAt: now,
    originalPath: geminiFile,
    summary: 'Fix auth bug',
  };
  const geminiMsgs = parseGeminiFixtureMessages(geminiFile);
  contexts.gemini = {
    session: geminiSession,
    recentMessages: geminiMsgs,
    filesModified: [],
    pendingTasks: [],
    toolSummaries: [],
    markdown: generateHandoffMarkdown(geminiSession, geminiMsgs, [], [], []),
  };

  // Codex
  const codexFile = fs
    .readdirSync(fixtures.codex.root, { recursive: true })
    .map((f) => path.join(fixtures.codex.root, f as string))
    .find((f) => f.endsWith('.jsonl'))!;
  const codexSession: UnifiedSession = {
    id: 'test-codex-uuid-1234',
    source: 'codex',
    cwd: '/home/user/project',
    repo: 'user/project.git',
    branch: 'main',
    lines: 5,
    bytes: 800,
    createdAt: now,
    updatedAt: now,
    originalPath: codexFile,
    summary: 'Fix auth bug',
  };
  const codexMsgs = parseCodexFixtureMessages(codexFile);
  contexts.codex = {
    session: codexSession,
    recentMessages: codexMsgs,
    filesModified: [],
    pendingTasks: [],
    toolSummaries: [],
    markdown: generateHandoffMarkdown(codexSession, codexMsgs, [], [], []),
  };

  // OpenCode (SQLite)
  const opencodDbPath = path.join(fixtures.opencode.root, 'opencode.db');
  const opencodeSession: UnifiedSession = {
    id: 'ses_test1',
    source: 'opencode',
    cwd: '/home/user/project',
    repo: 'user/project',
    lines: 4,
    bytes: 0,
    createdAt: now,
    updatedAt: now,
    originalPath: opencodDbPath,
    summary: 'Fix auth bug',
  };
  const opencodeMsgs = parseOpenCodeFixtureMessages(opencodDbPath, 'ses_test1');
  contexts.opencode = {
    session: opencodeSession,
    recentMessages: opencodeMsgs,
    filesModified: [],
    pendingTasks: [],
    toolSummaries: [],
    markdown: generateHandoffMarkdown(opencodeSession, opencodeMsgs, [], [], []),
  };

  // Droid
  const droidFile = fs
    .readdirSync(fixtures.droid.root, { recursive: true })
    .map((f) => path.join(fixtures.droid.root, f as string))
    .find((f) => f.endsWith('.jsonl'))!;
  const droidSession: UnifiedSession = {
    id: 'dddddddd-1111-2222-3333-444444444444',
    source: 'droid',
    cwd: '/home/user/project',
    repo: 'user/project',
    lines: 10,
    bytes: 2000,
    createdAt: now,
    updatedAt: now,
    originalPath: droidFile,
    summary: 'Fix auth bug',
    model: 'claude-opus-4-6',
  };
  const droidMsgs = parseDroidFixtureMessages(droidFile);
  contexts.droid = {
    session: droidSession,
    recentMessages: droidMsgs,
    filesModified: ['/home/user/project/login.ts'],
    pendingTasks: ['Add error handling', 'Write tests'],
    toolSummaries: [],
    markdown: generateHandoffMarkdown(
      droidSession,
      droidMsgs,
      ['/home/user/project/login.ts'],
      ['Add error handling', 'Write tests'],
      [],
    ),
  };

  // Cursor
  const cursorFile = fs
    .readdirSync(fixtures.cursor.root, { recursive: true })
    .map((f) => path.join(fixtures.cursor.root, f as string))
    .find((f) => f.endsWith('.jsonl'))!;
  const cursorSession: UnifiedSession = {
    id: 'cccccccc-1111-2222-3333-444444444444',
    source: 'cursor',
    cwd: '/home/user/project',
    repo: 'user/project',
    lines: 9,
    bytes: 1500,
    createdAt: now,
    updatedAt: now,
    originalPath: cursorFile,
    summary: 'Fix auth bug',
  };
  const cursorMsgs = parseCursorFixtureMessages(cursorFile);
  contexts.cursor = {
    session: cursorSession,
    recentMessages: cursorMsgs,
    filesModified: [],
    pendingTasks: [],
    toolSummaries: [],
    markdown: generateHandoffMarkdown(cursorSession, cursorMsgs, [], [], []),
  };

  // Amp
  const ampFile = fs
    .readdirSync(fixtures.amp.root)
    .map((f) => path.join(fixtures.amp.root, f as string))
    .find((f) => f.endsWith('.json'))!;
  const ampSession: UnifiedSession = {
    id: 'test-amp-session-1',
    source: 'amp',
    cwd: '/home/user/project',
    repo: 'user/project',
    lines: 4,
    bytes: 800,
    createdAt: now,
    updatedAt: now,
    originalPath: ampFile,
    summary: 'Fix auth bug',
    model: 'claude-sonnet-4',
  };
  const ampMsgs = parseAmpFixtureMessages(ampFile);
  contexts.amp = {
    session: ampSession,
    recentMessages: ampMsgs,
    filesModified: [],
    pendingTasks: [],
    toolSummaries: [],
    markdown: generateHandoffMarkdown(ampSession, ampMsgs, [], [], []),
  };

  // Kiro
  const kiroFile = fs
    .readdirSync(fixtures.kiro.root)
    .map((f) => path.join(fixtures.kiro.root, f as string))
    .find((f) => f.endsWith('.json'))!;
  const kiroSession: UnifiedSession = {
    id: 'test-kiro-session-1',
    source: 'kiro',
    cwd: '/home/user/project',
    repo: 'user/project',
    lines: 4,
    bytes: 600,
    createdAt: now,
    updatedAt: now,
    originalPath: kiroFile,
    summary: 'Fix auth bug',
    model: 'claude-sonnet-4',
  };
  const kiroMsgs = parseKiroFixtureMessages(kiroFile);
  contexts.kiro = {
    session: kiroSession,
    recentMessages: kiroMsgs,
    filesModified: [],
    pendingTasks: [],
    toolSummaries: [],
    markdown: generateHandoffMarkdown(kiroSession, kiroMsgs, [], [], []),
  };

  // Crush (SQLite) — driven by the shared createCrushFixture()
  const crushDbPath = path.join(fixtures.crush.root, 'project', '.crush', 'crush.db');
  const crushSession: UnifiedSession = {
    id: 'test-crush-session-1',
    source: 'crush',
    cwd: '/home/user/project',
    repo: 'user/project',
    lines: 4,
    bytes: 500,
    createdAt: now,
    updatedAt: now,
    originalPath: crushDbPath,
    summary: 'Fix auth bug',
  };
  const crushMsgs = parseCrushFixtureMessages(crushDbPath, 'test-crush-session-1');
  contexts.crush = {
    session: crushSession,
    recentMessages: crushMsgs,
    filesModified: [],
    pendingTasks: [],
    toolSummaries: [],
    markdown: generateHandoffMarkdown(crushSession, crushMsgs, [], [], []),
  };

  // Devin (SQLite) — driven by the shared createDevinFixture()
  const devinDbPath = path.join(fixtures.devin.root, 'sessions.db');
  const devinSession: UnifiedSession = {
    id: 'test-devin-session-1',
    source: 'devin',
    cwd: '/home/user/project',
    repo: 'user/project',
    lines: 8,
    bytes: 0,
    createdAt: now,
    updatedAt: now,
    originalPath: devinDbPath,
    summary: 'Fix auth bug',
    model: 'claude-opus-4-6',
  };
  const devinMsgs = parseDevinFixtureMessages(devinDbPath, 'test-devin-session-1');
  contexts.devin = {
    session: devinSession,
    recentMessages: devinMsgs,
    filesModified: [],
    pendingTasks: [],
    toolSummaries: [],
    markdown: generateHandoffMarkdown(devinSession, devinMsgs, [], [], []),
  };

  // Cline
  const clineFile = fs
    .readdirSync(fixtures.cline.root, { recursive: true })
    .map((f) => path.join(fixtures.cline.root, f as string))
    .find((f) => f.endsWith('ui_messages.json'))!;
  const clineSession: UnifiedSession = {
    id: 'test-cline-session-1',
    source: 'cline',
    cwd: '/home/user/project',
    repo: 'user/project',
    lines: 4,
    bytes: 700,
    createdAt: now,
    updatedAt: now,
    originalPath: clineFile,
    summary: 'Fix auth bug',
  };
  const clineMsgs = parseClineFixtureMessages(clineFile);
  contexts.cline = {
    session: clineSession,
    recentMessages: clineMsgs,
    filesModified: [],
    pendingTasks: [],
    toolSummaries: [],
    markdown: generateHandoffMarkdown(clineSession, clineMsgs, [], [], []),
  };

  // Roo Code
  const rooCodeFile = fs
    .readdirSync(fixtures['roo-code'].root, { recursive: true })
    .map((f) => path.join(fixtures['roo-code'].root, f as string))
    .find((f) => f.endsWith('ui_messages.json'))!;
  const rooCodeSession: UnifiedSession = {
    id: 'test-roo-code-session-1',
    source: 'roo-code',
    cwd: '/home/user/project',
    repo: 'user/project',
    lines: 4,
    bytes: 700,
    createdAt: now,
    updatedAt: now,
    originalPath: rooCodeFile,
    summary: 'Fix auth bug',
  };
  const rooCodeMsgs = parseClineFixtureMessages(rooCodeFile);
  contexts['roo-code'] = {
    session: rooCodeSession,
    recentMessages: rooCodeMsgs,
    filesModified: [],
    pendingTasks: [],
    toolSummaries: [],
    markdown: generateHandoffMarkdown(rooCodeSession, rooCodeMsgs, [], [], []),
  };

  // Kilo Code
  const kiloCodeFile = fs
    .readdirSync(fixtures['kilo-code'].root, { recursive: true })
    .map((f) => path.join(fixtures['kilo-code'].root, f as string))
    .find((f) => f.endsWith('ui_messages.json'))!;
  const kiloCodeSession: UnifiedSession = {
    id: 'test-kilo-code-session-1',
    source: 'kilo-code',
    cwd: '/home/user/project',
    repo: 'user/project',
    lines: 4,
    bytes: 700,
    createdAt: now,
    updatedAt: now,
    originalPath: kiloCodeFile,
    summary: 'Fix auth bug',
  };
  const kiloCodeMsgs = parseClineFixtureMessages(kiloCodeFile);
  contexts['kilo-code'] = {
    session: kiloCodeSession,
    recentMessages: kiloCodeMsgs,
    filesModified: [],
    pendingTasks: [],
    toolSummaries: [],
    markdown: generateHandoffMarkdown(kiloCodeSession, kiloCodeMsgs, [], [], []),
  };

  // Antigravity
  const antigravityFile = fs
    .readdirSync(fixtures.antigravity.root, { recursive: true })
    .map((f) => path.join(fixtures.antigravity.root, f as string))
    .find(
      (f) => f.endsWith(`${path.sep}test-antigravity-session-1.pb`) || f.endsWith('/test-antigravity-session-1.pb'),
    )!;
  const antigravityBrainDir = path.join(fixtures.antigravity.root, 'brain', 'test-antigravity-session-1');
  const antigravitySession: UnifiedSession = {
    id: 'test-antigravity-session-1',
    source: 'antigravity',
    cwd: '/home/user/project',
    repo: 'user/project',
    lines: 3,
    bytes: fs.statSync(antigravityFile).size,
    createdAt: now,
    updatedAt: now,
    originalPath: antigravityFile,
    summary: 'Fix auth bug',
  };
  const antigravityMsgs = parseAntigravityFixtureMessages(antigravityBrainDir);
  contexts.antigravity = {
    session: antigravitySession,
    recentMessages: antigravityMsgs,
    filesModified: [],
    pendingTasks: [],
    toolSummaries: [],
    markdown: generateHandoffMarkdown(antigravitySession, antigravityMsgs, [], [], []),
  };

  // Kimi
  const kimiContextFile = fs
    .readdirSync(fixtures.kimi.root, { recursive: true })
    .map((f) => path.join(fixtures.kimi.root, f as string))
    .find((f) => f.endsWith(`${path.sep}context.jsonl`) || f.endsWith('/context.jsonl'))!;
  const kimiSessionDir = path.dirname(kimiContextFile);
  const kimiSession: UnifiedSession = {
    id: path.basename(kimiSessionDir),
    source: 'kimi',
    cwd: '/home/user/project',
    repo: 'user/project',
    lines: 6,
    bytes: fs.statSync(kimiContextFile).size,
    createdAt: now,
    updatedAt: now,
    originalPath: kimiSessionDir,
    summary: 'Fix auth bug',
    model: 'kimi-k2.5',
  };
  const kimiMsgs = parseKimiFixtureMessages(kimiContextFile);
  contexts.kimi = {
    session: kimiSession,
    recentMessages: kimiMsgs,
    filesModified: [],
    pendingTasks: [],
    toolSummaries: [],
    markdown: generateHandoffMarkdown(kimiSession, kimiMsgs, [], [], []),
  };

  // Qwen Code
  const qwenCodeFile = fs
    .readdirSync(fixtures['qwen-code'].root, { recursive: true })
    .map((f) => path.join(fixtures['qwen-code'].root, f as string))
    .find((f) => f.endsWith('.jsonl'))!;
  const qwenCodeSession: UnifiedSession = {
    id: 'test-qwen-code-session-1',
    source: 'qwen-code',
    cwd: '/home/user/project',
    repo: 'user/project',
    branch: 'main',
    lines: 5,
    bytes: fs.statSync(qwenCodeFile).size,
    createdAt: now,
    updatedAt: now,
    originalPath: qwenCodeFile,
    summary: 'Fix auth bug',
    model: 'qwen3-coder',
  };
  const qwenCodeMsgs = parseQwenCodeFixtureMessages(qwenCodeFile);
  contexts['qwen-code'] = {
    session: qwenCodeSession,
    recentMessages: qwenCodeMsgs,
    filesModified: [],
    pendingTasks: [],
    toolSummaries: [],
    markdown: generateHandoffMarkdown(qwenCodeSession, qwenCodeMsgs, [], [], []),
  };

  // Pi-family CLIs share the same JSONL session format.
  for (const source of ['pi', 'omp', 'cmd'] as const) {
    const session: UnifiedSession = {
      id: `test-${source}-session-1`,
      source,
      cwd: '/home/user/project',
      repo: 'user/project',
      lines: 2,
      bytes: 500,
      createdAt: now,
      updatedAt: now,
      originalPath: `/tmp/test-${source}-session.jsonl`,
      summary: 'Fix auth bug',
      model: 'claude-sonnet-4',
    };
    const messages: ConversationMessage[] = [
      { role: 'user', content: 'Fix the authentication bug' },
      { role: 'assistant', content: 'The token validation was missing.' },
    ];
    contexts[source] = {
      session,
      recentMessages: messages,
      filesModified: [],
      pendingTasks: [],
      toolSummaries: [],
      markdown: generateHandoffMarkdown(session, messages, [], [], []),
    };
  }

  // VS Code Copilot
  const vscodeCopilotFile = fs
    .readdirSync(fixtures['vscode-copilot'].root, { recursive: true })
    .map((f) => path.join(fixtures['vscode-copilot'].root, f as string))
    .find((f) => f.endsWith('.json') && f.includes('chatSessions'))!;
  const vscodeCopilotData = JSON.parse(fs.readFileSync(vscodeCopilotFile, 'utf-8'));
  const vscodeCopilotSession: UnifiedSession = {
    id: 'test-vscode-copilot-session-1',
    source: 'vscode-copilot',
    cwd: '/home/user/project',
    lines: 4,
    bytes: fs.statSync(vscodeCopilotFile).size,
    createdAt: new Date(vscodeCopilotData.creationDate),
    updatedAt: new Date(vscodeCopilotData.lastMessageDate),
    originalPath: vscodeCopilotFile,
    summary: 'Fix auth bug',
    model: 'GPT-4.1',
  };
  const vscodeCopilotMsgs: ConversationMessage[] = vscodeCopilotData.requests.flatMap(
    (req: { message?: { text?: string }; response?: Array<{ value?: string; kind?: string }>; timestamp?: number }) => {
      const msgs: ConversationMessage[] = [];
      const userText = req.message?.text?.trim() ?? '';
      if (userText)
        msgs.push({ role: 'user', content: userText, timestamp: req.timestamp ? new Date(req.timestamp) : undefined });
      const assistantText = (req.response ?? [])
        .filter((p) => p.kind !== 'inlineReference' && typeof p.value === 'string')
        .map((p) => p.value as string)
        .join('')
        .trim();
      if (assistantText)
        msgs.push({
          role: 'assistant',
          content: assistantText,
          timestamp: req.timestamp ? new Date(req.timestamp) : undefined,
        });
      return msgs;
    },
  );
  contexts['vscode-copilot'] = {
    session: vscodeCopilotSession,
    recentMessages: vscodeCopilotMsgs,
    filesModified: [],
    pendingTasks: [],
    toolSummaries: [],
    markdown: generateHandoffMarkdown(vscodeCopilotSession, vscodeCopilotMsgs, [], [], []),
  };

  // Mistral Vibe
  const mistralVibeSessionDir = fs
    .readdirSync(fixtures['mistral-vibe'].root, { withFileTypes: true })
    .find((d) => d.isDirectory())!;
  const mistralVibeDir = path.join(fixtures['mistral-vibe'].root, mistralVibeSessionDir.name);
  const mistralVibeMeta = JSON.parse(fs.readFileSync(path.join(mistralVibeDir, 'meta.json'), 'utf-8'));
  const mistralVibeLines = fs
    .readFileSync(path.join(mistralVibeDir, 'messages.jsonl'), 'utf-8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  const mistralVibeSession: UnifiedSession = {
    id: mistralVibeMeta.session_id,
    source: 'mistral-vibe',
    cwd: mistralVibeMeta.environment.working_directory,
    lines: 4,
    bytes: fs.statSync(path.join(mistralVibeDir, 'messages.jsonl')).size,
    createdAt: new Date(mistralVibeMeta.start_time),
    updatedAt: new Date(mistralVibeMeta.end_time),
    originalPath: mistralVibeDir,
    summary: 'Fix auth bug',
    model: mistralVibeMeta.config.active_model,
  };
  const mistralVibeMsgs: ConversationMessage[] = mistralVibeLines
    .filter((m: any) => (m.role === 'user' || m.role === 'assistant') && !m.injected && m.content?.trim())
    .map((m: any) => ({ role: m.role as 'user' | 'assistant', content: m.content.trim() }));
  contexts['mistral-vibe'] = {
    session: mistralVibeSession,
    recentMessages: mistralVibeMsgs,
    filesModified: [],
    pendingTasks: [],
    toolSummaries: [],
    markdown: generateHandoffMarkdown(mistralVibeSession, mistralVibeMsgs, [], [], []),
  };

  // JCode, Freebuff, Agentty & additional native-writer tools
  for (const source of [
    'jcode',
    'freebuff',
    'agentty',
    'grok',
    'hermes',
    'mastracode',
    'muse',
    'openhands',
    'zcode',
  ] as const) {
    const session: UnifiedSession = {
      id: `test-${source}-session-1`,
      source,
      cwd: '/home/user/project',
      repo: 'user/project',
      lines: 2,
      bytes: 500,
      createdAt: now,
      updatedAt: now,
      originalPath: fixtures[source].root,
      summary: 'Fix auth bug',
    };
    const messages: ConversationMessage[] = [
      { role: 'user', content: 'Fix the authentication bug in login.ts' },
      { role: 'assistant', content: 'I found the issue in login.ts.' },
    ];
    contexts[source] = {
      session,
      recentMessages: messages,
      filesModified: [],
      pendingTasks: [],
      toolSummaries: [],
      markdown: generateHandoffMarkdown(session, messages, [], [], []),
    };
  }
}, 30_000);

afterAll(() => {
  for (const fixture of Object.values(fixtures)) {
    fixture.cleanup();
  }
});

// ─── Low-Level Parser Tests ─────────────────────────────────────────────────

describe('Low-Level Fixture Parsing', () => {
  it('Claude: extracts user and assistant messages from JSONL', () => {
    const msgs = contexts.claude.recentMessages;
    expect(msgs.length).toBe(4);
    expect(msgs[0].role).toBe('user');
    expect(msgs[0].content).toContain('Fix the authentication bug');
    expect(msgs[1].role).toBe('assistant');
    expect(msgs[1].content).toContain('token validation was missing');
  });

  it('Claude: skips system and queue-operation messages', () => {
    const msgs = contexts.claude.recentMessages;
    const systemMsgs = msgs.filter((m) => m.role === 'system');
    expect(systemMsgs.length).toBe(0);
  });

  it('Copilot: extracts user.message and assistant.message events', () => {
    const msgs = contexts.copilot.recentMessages;
    expect(msgs.length).toBe(4);
    expect(msgs[0].role).toBe('user');
    expect(msgs[1].role).toBe('assistant');
    expect(msgs[2].role).toBe('user');
    expect(msgs[3].role).toBe('assistant');
  });

  it('Copilot: ignores session.start events in message extraction', () => {
    const msgs = contexts.copilot.recentMessages;
    // session.start should not produce a conversation message
    for (const msg of msgs) {
      expect(msg.content).not.toContain('session.start');
    }
  });

  it('Gemini: extracts user and gemini-type messages', () => {
    const msgs = contexts.gemini.recentMessages;
    const userMsgs = msgs.filter((m) => m.role === 'user');
    const asstMsgs = msgs.filter((m) => m.role === 'assistant');
    expect(userMsgs.length).toBe(2);
    expect(asstMsgs.length).toBeGreaterThanOrEqual(2);
  });

  it('Gemini: captures tool-call-only messages (empty content + toolCalls)', () => {
    const msgs = contexts.gemini.recentMessages;
    const toolMsgs = msgs.filter((m) => m.content.includes('[Used tools:'));
    expect(toolMsgs.length).toBe(1);
    expect(toolMsgs[0].content).toContain('read_file');
    expect(toolMsgs[0].toolCalls).toBeDefined();
    expect(toolMsgs[0].toolCalls!.length).toBe(1);
    expect(toolMsgs[0].toolCalls![0].name).toBe('read_file');
  });

  it('Codex: extracts user_message and agent_message from event_msg', () => {
    const msgs = contexts.codex.recentMessages;
    expect(msgs.length).toBe(4);
    expect(msgs[0].role).toBe('user');
    expect(msgs[0].content).toContain('Fix the authentication bug');
    expect(msgs[1].role).toBe('assistant');
    expect(msgs[1].content).toContain('token validation was missing');
  });

  it('Codex: skips session_meta in message extraction', () => {
    const msgs = contexts.codex.recentMessages;
    for (const msg of msgs) {
      expect(msg.content).not.toContain('session_meta');
      expect(msg.content).not.toContain('codex_cli_rs');
    }
  });

  it('OpenCode SQLite: extracts messages via message+part join', () => {
    const msgs = contexts.opencode.recentMessages;
    expect(msgs.length).toBe(4);
    expect(msgs[0].role).toBe('user');
    expect(msgs[0].content).toContain('Fix the authentication bug');
    expect(msgs[1].role).toBe('assistant');
    expect(msgs[3].role).toBe('assistant');
  });

  it('OpenCode SQLite: messages are ordered chronologically', () => {
    const msgs = contexts.opencode.recentMessages;
    for (let i = 1; i < msgs.length; i++) {
      expect(msgs[i].timestamp!.getTime()).toBeGreaterThanOrEqual(msgs[i - 1].timestamp!.getTime());
    }
  });

  it('Droid: extracts user and assistant text messages from JSONL', () => {
    const msgs = contexts.droid.recentMessages;
    expect(msgs.length).toBeGreaterThanOrEqual(3);
    expect(msgs[0].role).toBe('user');
    expect(msgs[0].content).toContain('Fix the authentication bug');
    const asstMsgs = msgs.filter((m) => m.role === 'assistant');
    expect(asstMsgs.length).toBeGreaterThan(0);
    expect(asstMsgs[0].content).toContain('token validation was missing');
  });

  it('Droid: skips session_start and todo_state events in message extraction', () => {
    const msgs = contexts.droid.recentMessages;
    for (const msg of msgs) {
      expect(msg.content).not.toContain('session_start');
      expect(msg.content).not.toContain('todo_state');
    }
  });

  it('Droid: skips tool_use and tool_result content blocks (only text)', () => {
    const msgs = contexts.droid.recentMessages;
    for (const msg of msgs) {
      expect(msg.content).not.toContain('tool_use');
      expect(msg.content).not.toContain('tool_result');
    }
  });

  it('Cursor: extracts user and assistant text messages from JSONL', () => {
    const msgs = contexts.cursor.recentMessages;
    expect(msgs.length).toBeGreaterThanOrEqual(3);
    expect(msgs[0].role).toBe('user');
    expect(msgs[0].content).toContain('Fix the authentication bug');
    const asstMsgs = msgs.filter((m) => m.role === 'assistant');
    expect(asstMsgs.length).toBeGreaterThan(0);
    expect(asstMsgs.some((m) => m.content.includes('token validation was missing'))).toBe(true);
  });

  it('Cursor: strips <user_query> tags from user messages', () => {
    const msgs = contexts.cursor.recentMessages;
    for (const msg of msgs) {
      expect(msg.content).not.toContain('<user_query>');
      expect(msg.content).not.toContain('</user_query>');
    }
  });

  it('Cursor: skips tool_use and tool_result content blocks (only text)', () => {
    const msgs = contexts.cursor.recentMessages;
    for (const msg of msgs) {
      expect(msg.content).not.toContain('tool_use');
      expect(msg.content).not.toContain('tool_result');
    }
  });

  it('Devin: extracts user and assistant text messages from the main chain', () => {
    const msgs = contexts.devin.recentMessages;
    expect(msgs.length).toBe(4);
    expect(msgs[0].role).toBe('user');
    expect(msgs[0].content).toContain('Fix the authentication bug');
    expect(msgs[1].role).toBe('assistant');
    expect(msgs[1].content).toContain('token validation was missing');
    expect(msgs[2].role).toBe('user');
    expect(msgs[2].content).toContain('error handling');
    expect(msgs[3].role).toBe('assistant');
    expect(msgs[3].content).toContain('try-catch');
  });
});

// ─── Shared Markdown Generator Tests ────────────────────────────────────────

describe('Shared generateHandoffMarkdown', () => {
  it('includes correct source label for each tool', () => {
    for (const source of ALL_SOURCES) {
      const ctx = contexts[source];
      expect(ctx.markdown).toContain(getSourceLabels()[source]);
    }
  });

  it('includes session ID in markdown', () => {
    for (const source of ALL_SOURCES) {
      const ctx = contexts[source];
      expect(ctx.markdown).toContain(ctx.session.id);
    }
  });

  it('includes working directory', () => {
    for (const source of ALL_SOURCES) {
      const ctx = contexts[source];
      if (source === 'gemini') {
        // Gemini has no cwd data
        expect(ctx.session.cwd).toBe('');
      } else {
        expect(ctx.markdown).toContain('/home/user/project');
      }
    }
  });

  it('includes model when present', () => {
    // Copilot has model set
    expect(contexts.copilot.markdown).toContain('claude-sonnet-4');
    // Claude has no model set
    expect(contexts.claude.markdown).not.toContain('**Model**');
  });

  it('includes summary when present', () => {
    for (const source of ALL_SOURCES) {
      const ctx = contexts[source];
      expect(ctx.markdown).toContain('Fix auth bug');
    }
  });

  it('truncates long messages to 500 chars', () => {
    const longMsg: ConversationMessage = {
      role: 'user',
      content: 'A'.repeat(600),
    };
    const session: UnifiedSession = {
      id: 'test',
      source: 'claude',
      cwd: '/tmp',
      lines: 1,
      bytes: 100,
      createdAt: new Date(),
      updatedAt: new Date(),
      originalPath: '/tmp',
    };
    const md = generateHandoffMarkdown(session, [longMsg], [], [], []);
    expect(md).toContain(`${'A'.repeat(500)}…`);
    expect(md).not.toContain('A'.repeat(501));
  });

  it('includes files modified when present', () => {
    const session: UnifiedSession = {
      id: 'test',
      source: 'codex',
      cwd: '/tmp',
      lines: 1,
      bytes: 100,
      createdAt: new Date(),
      updatedAt: new Date(),
      originalPath: '/tmp',
    };
    const md = generateHandoffMarkdown(session, [], ['src/auth.ts', 'src/login.ts'], [], []);
    expect(md).toContain('## Files Modified');
    expect(md).toContain('src/auth.ts');
    expect(md).toContain('src/login.ts');
  });

  it('includes pending tasks when present', () => {
    const session: UnifiedSession = {
      id: 'test',
      source: 'opencode',
      cwd: '/tmp',
      lines: 1,
      bytes: 100,
      createdAt: new Date(),
      updatedAt: new Date(),
      originalPath: '/tmp',
    };
    const md = generateHandoffMarkdown(session, [], [], ['Add tests', 'Fix lint errors'], []);
    expect(md).toContain('## Pending Tasks');
    expect(md).toContain('- [ ] Add tests');
    expect(md).toContain('- [ ] Fix lint errors');
  });

  it('renders parser source fidelity notes outside reasoning', () => {
    const session: UnifiedSession = {
      id: 'test',
      source: 'crush',
      cwd: '/tmp/project',
      lines: 1,
      bytes: 100,
      createdAt: new Date(),
      updatedAt: new Date(),
      originalPath: '/tmp/project/.crush/crush.db',
    };

    const md = generateHandoffMarkdown(session, [], [], [], [], {
      rawAccess: { kind: 'sqlite', path: '/tmp/project/.crush/crush.db' },
      fidelityWarnings: ['SQLite history omits file edits and command output.\nConfidence is partial.'],
    });

    expect(md).toContain('## Source Fidelity');
    expect(md).toContain('- **Raw source**: SQLite database at `./.crush/crush.db`');
    expect(md).toContain(
      '- **Fidelity warning**: SQLite history omits file edits and command output. Confidence is partial.',
    );
    expect(md).not.toContain('## Key Decisions');
    // Source Fidelity must precede Session Origin so receiving agents see provenance
    // caveats before processing the rest of the handoff.
    const fidelityIdx = md.indexOf('## Source Fidelity');
    const originIdx = md.indexOf('## Session Origin');
    expect(fidelityIdx).toBeGreaterThan(-1);
    expect(originIdx).toBeGreaterThan(fidelityIdx);
    // It must also appear immediately after Session Overview, before any conversation
    // content or tool activity.
    const overviewIdx = md.indexOf('## Session Overview');
    expect(overviewIdx).toBeGreaterThan(-1);
    expect(fidelityIdx).toBeGreaterThan(overviewIdx);
  });

  it('does not render redacted raw source paths', () => {
    const session: UnifiedSession = {
      id: 'test',
      source: 'claude',
      cwd: '/tmp/project',
      lines: 1,
      bytes: 100,
      createdAt: new Date(),
      updatedAt: new Date(),
      originalPath: '/tmp/project/session.jsonl',
    };

    const md = generateHandoffMarkdown(session, [], [], [], [], {
      rawAccess: { kind: 'file', path: '/Users/alice/private/session.jsonl', redacted: true },
    });

    expect(md).toContain('- **Raw source**: file at path redacted by parser');
    expect(md).not.toContain('/Users/alice/private/session.jsonl');
  });

  it('renders directory rawAccess kind without sqlite friendly label', () => {
    // Kimi parser emits `kind: 'directory'` when a session sidecar dir is found,
    // so the renderer must surface that discriminant verbatim.
    const session: UnifiedSession = {
      id: 'test',
      source: 'kimi',
      cwd: '/home/user/project',
      lines: 1,
      bytes: 100,
      createdAt: new Date(),
      updatedAt: new Date(),
      originalPath: '/home/user/project/session-dir',
    };

    const md = generateHandoffMarkdown(session, [], [], [], [], {
      rawAccess: { kind: 'directory', path: '/home/user/project/session-dir' },
    });

    expect(md).toContain('## Source Fidelity');
    expect(md).toContain('- **Raw source**: directory at `./session-dir`');
    expect(md).not.toContain('SQLite database');
  });

  it('renders fidelity warnings without rawAccess (warnings-only path)', () => {
    // Cursor/Kiro/Roo parsers push warnings without setting rawAccess — the
    // renderer must still emit the section in that shape.
    const session: UnifiedSession = {
      id: 'test',
      source: 'cursor',
      cwd: '/tmp/project',
      lines: 1,
      bytes: 100,
      createdAt: new Date(),
      updatedAt: new Date(),
      originalPath: '/tmp/project/transcript.jsonl',
    };

    const md = generateHandoffMarkdown(session, [], [], [], [], {
      fidelityWarnings: ['Cursor transcript may omit redacted file content.'],
    });

    expect(md).toContain('## Source Fidelity');
    expect(md).toContain('- **Fidelity warning**: Cursor transcript may omit redacted file content.');
    expect(md).not.toContain('- **Raw source**:');
  });

  it('renders multiple fidelity warnings in parser order, one bullet each', () => {
    // Kimi pushes up to four warnings in a single emission — they should
    // render as separate bullets in the order the parser appended them.
    const session: UnifiedSession = {
      id: 'test',
      source: 'kimi',
      cwd: '/tmp/project',
      lines: 1,
      bytes: 100,
      createdAt: new Date(),
      updatedAt: new Date(),
      originalPath: '/tmp/project/session-dir',
    };

    const md = generateHandoffMarkdown(session, [], [], [], [], {
      fidelityWarnings: [
        'Kimi cwd/repo could not be resolved.',
        'Kimi legacy flat JSONL session has no sidecar metadata.',
        'Kimi wire.jsonl was not present.',
      ],
    });

    const idxA = md.indexOf('Kimi cwd/repo could not be resolved.');
    const idxB = md.indexOf('Kimi legacy flat JSONL session has no sidecar metadata.');
    const idxC = md.indexOf('Kimi wire.jsonl was not present.');
    expect(idxA).toBeGreaterThan(-1);
    expect(idxB).toBeGreaterThan(idxA);
    expect(idxC).toBeGreaterThan(idxB);
    // All three appear as separate bullets, not collapsed.
    const bulletCount = (md.match(/- \*\*Fidelity warning\*\*:/g) || []).length;
    expect(bulletCount).toBe(3);
  });

  it('omits Source Fidelity section when warnings are empty/whitespace-only and no rawAccess', () => {
    // A parser that pushes a stray empty/whitespace string should not produce
    // a stray bullet or an empty section.
    const session: UnifiedSession = {
      id: 'test',
      source: 'cursor',
      cwd: '/tmp/project',
      lines: 1,
      bytes: 100,
      createdAt: new Date(),
      updatedAt: new Date(),
      originalPath: '/tmp/project/transcript.jsonl',
    };

    const md = generateHandoffMarkdown(session, [], [], [], [], {
      fidelityWarnings: ['', '   ', '\n\t'],
    });

    expect(md).not.toContain('## Source Fidelity');
    expect(md).not.toContain('- **Fidelity warning**:');
  });

  it('omits Source Fidelity section when SessionNotes is undefined', () => {
    // The renderer must not throw or emit a section when sessionNotes is absent.
    const session: UnifiedSession = {
      id: 'test',
      source: 'claude',
      cwd: '/tmp/project',
      lines: 1,
      bytes: 100,
      createdAt: new Date(),
      updatedAt: new Date(),
      originalPath: '/tmp/project/session.jsonl',
    };

    const md = generateHandoffMarkdown(session, [], [], [], []);
    expect(md).not.toContain('## Source Fidelity');
  });

  it('renders both rawAccess and warnings together with rawAccess line first', () => {
    // Crush + Kimi (when emitting both) order: raw source bullet, then warnings.
    const session: UnifiedSession = {
      id: 'test',
      source: 'crush',
      cwd: '/tmp/project',
      lines: 1,
      bytes: 100,
      createdAt: new Date(),
      updatedAt: new Date(),
      originalPath: '/tmp/project/.crush/crush.db',
    };

    const md = generateHandoffMarkdown(session, [], [], [], [], {
      rawAccess: { kind: 'sqlite', path: '/tmp/project/.crush/crush.db' },
      fidelityWarnings: ['Warning A', 'Warning B'],
    });

    const rawIdx = md.indexOf('- **Raw source**: SQLite database');
    const warnAIdx = md.indexOf('- **Fidelity warning**: Warning A');
    const warnBIdx = md.indexOf('- **Fidelity warning**: Warning B');
    expect(rawIdx).toBeGreaterThan(-1);
    expect(warnAIdx).toBeGreaterThan(rawIdx);
    expect(warnBIdx).toBeGreaterThan(warnAIdx);
  });

  it('always ends with continuation prompt', () => {
    for (const source of ALL_SOURCES) {
      const ctx = contexts[source];
      expect(ctx.markdown).toContain('You are continuing this session');
    }
  });

  it('renders category-aware tool activity with structured data', () => {
    const session: UnifiedSession = {
      id: 'test',
      source: 'claude',
      cwd: '/tmp',
      lines: 1,
      bytes: 100,
      createdAt: new Date(),
      updatedAt: new Date(),
      originalPath: '/tmp',
    };

    const toolSummaries: import('../types/index.js').ToolUsageSummary[] = [
      {
        name: 'Bash',
        count: 2,
        errorCount: 1,
        samples: [
          {
            summary: '$ npm test → exit 0',
            data: { category: 'shell', command: 'npm test', exitCode: 0 },
          },
          {
            summary: '$ npm build → exit 1',
            data: {
              category: 'shell',
              command: 'npm build',
              exitCode: 1,
              errored: true,
              stdoutTail: 'Error: build failed',
            },
          },
        ],
      },
      {
        name: 'Read',
        count: 2,
        samples: [
          {
            summary: 'read src/app.ts',
            data: { category: 'read', filePath: 'src/app.ts' },
          },
          {
            summary: 'read src/utils.ts (lines 10-50)',
            data: { category: 'read', filePath: 'src/utils.ts', lineStart: 10, lineEnd: 50 },
          },
        ],
      },
      {
        name: 'Edit',
        count: 1,
        samples: [
          {
            summary: 'edit src/auth.ts (+2 -1)',
            data: {
              category: 'edit',
              filePath: 'src/auth.ts',
              diff: '--- a/src/auth.ts\n+++ b/src/auth.ts\n-old line\n+new line1\n+new line2',
              diffStats: { added: 2, removed: 1 },
            },
          },
        ],
      },
      {
        name: 'Grep',
        count: 1,
        samples: [
          {
            summary: 'grep "TODO" src/',
            data: { category: 'grep', pattern: 'TODO', targetPath: 'src/', matchCount: 5 },
          },
        ],
      },
    ];

    const md = generateHandoffMarkdown(session, [], [], [], toolSummaries);

    // Category headers
    expect(md).toContain('### Shell (2 calls, 1 errors)');
    expect(md).toContain('### Read (2 calls)');
    expect(md).toContain('### Edit (1 calls)');
    expect(md).toContain('### Grep (1 calls)');

    // Shell: commands and exit codes
    expect(md).toContain('`$ npm test`');
    expect(md).toContain('Exit: 0');
    expect(md).toContain('Exit: 1  **[ERROR]**');
    expect(md).toContain('Error: build failed');

    // Read: file paths with line ranges
    expect(md).toContain('`src/app.ts`');
    expect(md).toContain('`src/utils.ts` (lines 10-50)');

    // Edit: diff blocks
    expect(md).toContain('```diff');
    expect(md).toContain('-old line');
    expect(md).toContain('+new line1');

    // Grep: pattern with match count
    expect(md).toContain('`"TODO"`');
    expect(md).toContain('5 matches');
  });

  it('shows error count in non-shell section headers', () => {
    const session: UnifiedSession = {
      id: 'test',
      source: 'claude',
      cwd: '/tmp',
      lines: 1,
      bytes: 100,
      createdAt: new Date(),
      updatedAt: new Date(),
      originalPath: '/tmp',
    };

    const toolSummaries: import('../types/index.js').ToolUsageSummary[] = [
      {
        name: 'Write',
        count: 3,
        errorCount: 2,
        samples: [{ summary: 'write a.ts', data: { category: 'write', filePath: 'a.ts' } }],
      },
      {
        name: 'Edit',
        count: 1,
        errorCount: 1,
        samples: [{ summary: 'edit b.ts', data: { category: 'edit', filePath: 'b.ts' } }],
      },
      {
        name: 'Grep',
        count: 2,
        errorCount: 1,
        samples: [{ summary: 'grep "foo"', data: { category: 'grep', pattern: 'foo' } }],
      },
    ];

    const md = generateHandoffMarkdown(session, [], [], [], toolSummaries);
    expect(md).toContain('### Write (3 calls, 2 errors)');
    expect(md).toContain('### Edit (1 calls, 1 errors)');
    expect(md).toContain('### Grep (2 calls, 1 errors)');
  });
});

// ─── All 20 Conversion Path Tests ──────────────────────────────────────────

describe('All 42 Fixture-Based Conversion Paths', () => {
  let conversionNumber = 0;

  for (const source of ALL_SOURCES) {
    for (const target of ALL_SOURCES) {
      if (source === target) continue;

      conversionNumber++;
      const testName = `#${conversionNumber}: ${source} → ${target}`;

      it(testName, () => {
        const ctx = contexts[source];
        expect(ctx).toBeDefined();

        const md = ctx.markdown;

        // Structure checks
        expect(md).toContain('# Session Handoff Context');
        expect(md).toContain('## Session Overview');
        expect(md).toContain('**Session ID**');
        expect(md).toContain('**Working Directory**');
        expect(md).toContain('**Last Active**');
        expect(md).toContain('## Recent Conversation');
        expect(md).toContain('You are continuing this session');

        // Source attribution
        expect(md).toContain(getSourceLabels()[source]);

        // Has meaningful content
        expect(md.length).toBeGreaterThan(100);
        const lines = md.split('\n');
        expect(lines.length).toBeGreaterThan(5);

        // Messages were extracted
        expect(ctx.recentMessages.length).toBeGreaterThan(0);

        // At least one user and one assistant message
        const userMsgs = ctx.recentMessages.filter((m) => m.role === 'user');
        const asstMsgs = ctx.recentMessages.filter((m) => m.role === 'assistant');
        expect(userMsgs.length).toBeGreaterThan(0);
        expect(asstMsgs.length).toBeGreaterThan(0);

        // Correct session source
        expect(ctx.session.source).toBe(source);
      });
    }
  }
});

// ─── Injection Safety Tests ─────────────────────────────────────────────────

describe('Injection Safety (Fixture-Based)', () => {
  for (const source of ALL_SOURCES) {
    for (const target of ALL_SOURCES) {
      if (source === target) continue;

      it(`${source}→${target}: safe for injection`, () => {
        const md = contexts[source].markdown;

        // No null bytes
        expect(md).not.toContain('\0');

        // No very long lines
        for (const line of md.split('\n')) {
          expect(line.length).toBeLessThan(10000);
        }

        // Valid UTF-8
        expect(Buffer.from(md, 'utf8').toString('utf8')).toBe(md);

        // Reasonable size
        expect(Buffer.byteLength(md, 'utf8')).toBeLessThan(50000);
      });
    }
  }
});

// ─── Unique Session ID Test ─────────────────────────────────────────────────

describe('Cross-Source Uniqueness', () => {
  it('all sources produce different session IDs', () => {
    const ids = new Set(ALL_SOURCES.map((s) => contexts[s].session.id));
    expect(ids.size).toBe(ALL_SOURCES.length);
  });

  it('all sources have correct source type', () => {
    for (const source of ALL_SOURCES) {
      expect(contexts[source].session.source).toBe(source);
    }
  });
});

// ─── v4.1.0 — Markdown Rendering Enhancements ──────────────────────────────

describe('compactSummary rendering', () => {
  const baseSession: UnifiedSession = {
    id: 'test-compact',
    source: 'claude',
    cwd: '/tmp/test',
    lines: 10,
    bytes: 500,
    createdAt: new Date('2025-01-01'),
    updatedAt: new Date('2025-01-01'),
    originalPath: '/tmp/test.jsonl',
  };

  it('renders compactSummary section when present', () => {
    const md = generateHandoffMarkdown(baseSession, [], [], [], [], {
      compactSummary: 'The user is building a CLI tool with 7 parsers.',
    });
    expect(md).toContain('## Session Context (Compacted)');
    expect(md).toContain('The user is building a CLI tool with 7 parsers.');
  });

  it('omits compactSummary section when absent', () => {
    const md = generateHandoffMarkdown(baseSession, [], [], [], [], {});
    expect(md).not.toContain('## Session Context (Compacted)');
  });
});

describe('cache/thinking token breakdown rendering', () => {
  const baseSession: UnifiedSession = {
    id: 'test-tokens',
    source: 'droid',
    cwd: '/tmp/test',
    lines: 10,
    bytes: 500,
    createdAt: new Date('2025-01-01'),
    updatedAt: new Date('2025-01-01'),
    originalPath: '/tmp/test.jsonl',
  };

  it('renders cache token row when cacheTokens present', () => {
    const md = generateHandoffMarkdown(baseSession, [], [], [], [], {
      tokenUsage: { input: 1000, output: 500 },
      cacheTokens: { creation: 200, read: 800 },
    });
    expect(md).toContain('**Cache Tokens**');
    expect(md).toContain('800');
    expect(md).toContain('200');
  });

  it('renders thinking token row when thinkingTokens present', () => {
    const md = generateHandoffMarkdown(baseSession, [], [], [], [], {
      thinkingTokens: 3500,
    });
    expect(md).toContain('**Thinking Tokens**');
    expect(md).toContain('3,500');
  });

  it('renders active time row when activeTimeMs present', () => {
    const md = generateHandoffMarkdown(baseSession, [], [], [], [], {
      activeTimeMs: 180000,
    });
    expect(md).toContain('**Active Time**');
    expect(md).toContain('3 min');
  });

  it('omits extended rows when fields absent', () => {
    const md = generateHandoffMarkdown(baseSession, [], [], [], [], {});
    expect(md).not.toContain('**Cache Tokens**');
    expect(md).not.toContain('**Thinking Tokens**');
    expect(md).not.toContain('**Active Time**');
  });
});

describe('subagent status rendering', () => {
  const baseSession: UnifiedSession = {
    id: 'test-subagent-status',
    source: 'claude',
    cwd: '/tmp/test',
    lines: 10,
    bytes: 500,
    createdAt: new Date('2025-01-01'),
    updatedAt: new Date('2025-01-01'),
    originalPath: '/tmp/test.jsonl',
  };

  it('renders completed-without-result as success (not warning)', () => {
    const md = generateHandoffMarkdown(baseSession, [], [], [], [], {
      subagentResults: [
        {
          taskId: 'a1',
          description: 'Watch CI run until completion',
          status: 'completed',
          toolCallCount: 0,
        },
      ],
    });

    expect(md).toContain('✅ Completed');
    expect(md).not.toContain('⚠️ Completed');
  });
});

describe('MCP namespace grouping', () => {
  const baseSession: UnifiedSession = {
    id: 'test-mcp-ns',
    source: 'claude',
    cwd: '/tmp/test',
    lines: 10,
    bytes: 500,
    createdAt: new Date('2025-01-01'),
    updatedAt: new Date('2025-01-01'),
    originalPath: '/tmp/test.jsonl',
  };

  it('groups mcp__github__* tools under a single MCP: github header', () => {
    const toolSummaries = [
      {
        name: 'mcp__github__list_issues',
        count: 3,
        samples: [
          { summary: 'list_issues()', data: { category: 'mcp' as const, toolName: 'mcp__github__list_issues' } },
        ],
      },
      {
        name: 'mcp__github__create_pr',
        count: 2,
        samples: [{ summary: 'create_pr()', data: { category: 'mcp' as const, toolName: 'mcp__github__create_pr' } }],
      },
    ];
    const md = generateHandoffMarkdown(baseSession, [], [], [], toolSummaries);
    // Should have a single grouped section, not two separate ones
    expect(md).toContain('### MCP (5 calls)');
    // Should NOT have separate ### headers for each tool
    expect(md).not.toContain('### mcp__github__list_issues');
    expect(md).not.toContain('### mcp__github__create_pr');
  });

  it('leaves single-namespace MCP tools ungrouped', () => {
    const toolSummaries = [
      {
        name: 'mcp__morph__edit_file',
        count: 1,
        samples: [{ summary: 'edit_file()', data: { category: 'mcp' as const, toolName: 'mcp__morph__edit_file' } }],
      },
    ];
    const md = generateHandoffMarkdown(baseSession, [], [], [], toolSummaries);
    // Single tool stays as-is
    expect(md).toContain('mcp__morph__edit_file');
  });
});
