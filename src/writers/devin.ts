import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import type { SessionContext } from '../types/index.js';
import { homeDir } from '../utils/parser-helpers.js';
import type { NativeWriteResult } from './jcode.js';
import { translateToolCallForTarget } from './tool-translator.js';

function getDevinDbPath(): string {
  const explicit = process.env.DEVIN_CLI_HOME?.trim();
  if (explicit) {
    return path.join(path.resolve(explicit), 'sessions.db');
  }
  if (process.platform === 'win32' && process.env.APPDATA) {
    return path.join(process.env.APPDATA, 'devin', 'cli', 'sessions.db');
  }
  if (process.platform === 'darwin') {
    return path.join(homeDir(), 'Library', 'Application Support', 'devin', 'cli', 'sessions.db');
  }
  const xdg = process.env.XDG_DATA_HOME?.trim();
  const base = xdg ? path.resolve(xdg) : path.join(homeDir(), '.local', 'share');
  return path.join(base, 'devin', 'cli', 'sessions.db');
}

interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): void;
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  };
  close(): void;
}

function openSqliteSync(dbPath: string): SqliteDb {
  const req = createRequire(import.meta.url);
  const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string) => SqliteDb };
  return new DatabaseSync(dbPath);
}

function ensureDevinSchema(db: SqliteDb): void {
  const hasSessions = Boolean(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get(),
  );
  if (hasSessions) return;

  db.exec(`
    CREATE TABLE refinery_schema_history(
      version int4 PRIMARY KEY, name VARCHAR(255), applied_on VARCHAR(255), checksum VARCHAR(255));
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, working_directory TEXT NOT NULL, backend_type TEXT NOT NULL,
      model TEXT NOT NULL, agent_mode TEXT NOT NULL, created_at INTEGER NOT NULL,
      last_activity_at INTEGER NOT NULL, title TEXT, main_chain_id INTEGER,
      shell_last_seen_index INTEGER DEFAULT 0, cogs_json TEXT, workspace_dirs TEXT,
      hidden INTEGER NOT NULL DEFAULT 0, metadata TEXT);
    CREATE INDEX idx_sessions_activity ON sessions(last_activity_at DESC);
    CREATE INDEX idx_sessions_hidden ON sessions(hidden);
    CREATE TABLE prompt_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT, content TEXT NOT NULL,
      timestamp INTEGER NOT NULL, session_id TEXT NOT NULL, is_shell INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX idx_prompt_history_timestamp ON prompt_history(timestamp DESC);
    CREATE INDEX idx_prompt_history_session ON prompt_history(session_id);
    CREATE TABLE message_nodes (
      row_id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
      node_id INTEGER NOT NULL, parent_node_id INTEGER, chat_message TEXT NOT NULL,
      created_at INTEGER NOT NULL, metadata TEXT,
      FOREIGN KEY (session_id) REFERENCES sessions(id), UNIQUE(session_id, node_id));
    CREATE INDEX idx_message_nodes_session ON message_nodes(session_id);
    CREATE TABLE rendered_commits (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
      sequence_number INTEGER, rendered_html TEXT, created_at INTEGER NOT NULL);
    CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE tool_call_state (
      session_id TEXT NOT NULL, tool_call_id TEXT NOT NULL,
      tool_call_json TEXT, tool_call_update_json TEXT);
  `);
}

/**
 * Insert a brand-new session into Devin CLI's shared sessions.db
 * (%APPDATA%/devin/cli/sessions.db on Windows, ~/Library/Application Support/devin/cli/sessions.db
 * on macOS, $XDG_DATA_HOME/devin/cli/sessions.db on Linux).
 * Schema & message_nodes format for Devin CLI sessions.db.
 * Preserves text, linked tool calls/results, and flattens compaction summaries.
 * Uses a single BEGIN IMMEDIATE transaction and never modifies existing sessions.
 */
export function writeDevinNativeSession(context: SessionContext): NativeWriteResult {
  const dbPath = getDevinDbPath();
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  const sessionId = crypto.randomUUID();
  const cwd = path.resolve(context.session.cwd || process.cwd());
  const startSec = Math.floor((context.session.createdAt?.getTime() ?? Date.now()) / 1000);
  const title = context.session.summary || `Handoff from ${context.session.source}`;
  const model = context.session.model || 'swe-2-flash-medium';

  const db = openSqliteSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 3000; PRAGMA foreign_keys = ON;');
    ensureDevinSchema(db);

    const sessionCols = new Set(
      (db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).map((c) => c.name),
    );
    const hasWorkspaceDirs = sessionCols.has('workspace_dirs');
    const hasMetadata = sessionCols.has('metadata');
    const hasPromptHistory = Boolean(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'prompt_history'").get(),
    );

    db.exec('BEGIN IMMEDIATE;');
    try {
      const existing = db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(sessionId);
      if (existing) {
        throw new Error(`Devin session ID already exists: ${sessionId}`);
      }

      if (hasWorkspaceDirs && hasMetadata) {
        db.prepare(
          `INSERT INTO sessions(
            id, working_directory, backend_type, model, agent_mode,
            created_at, last_activity_at, title, main_chain_id,
            shell_last_seen_index, cogs_json, workspace_dirs, hidden, metadata
          ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, ?, 0, ?)`,
        ).run(
          sessionId,
          cwd,
          'windsurf',
          model,
          'normal',
          startSec,
          startSec,
          title,
          JSON.stringify([]),
          JSON.stringify({ continues: { source: context.session.source, sourceSessionId: context.session.id } }),
        );
      } else {
        db.prepare(
          `INSERT INTO sessions(
            id, working_directory, backend_type, model, agent_mode,
            created_at, last_activity_at, title, main_chain_id, hidden
          ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, NULL, 0)`,
        ).run(sessionId, cwd, 'windsurf', model, 'normal', startSec, startSec, title);
      }

      const insertNode = db.prepare(
        'INSERT INTO message_nodes(session_id, node_id, parent_node_id, chat_message, created_at, metadata) VALUES(?, ?, ?, ?, ?, ?)',
      );
      const insertPrompt = hasPromptHistory
        ? db.prepare('INSERT INTO prompt_history(content, timestamp, session_id, is_shell) VALUES(?, ?, ?, 0)')
        : null;

      let nodeId = 1;
      let parentId: number | null = null;
      let clock = startSec;

      const appendNode = (chatMessage: Record<string, unknown>, tsOverride?: Date, nodeMeta?: string): number => {
        const observed = tsOverride ? Math.floor(tsOverride.getTime() / 1000) : clock;
        const created = Math.max(clock, observed);
        const currentId = nodeId;
        insertNode.run(sessionId, currentId, parentId, JSON.stringify(chatMessage), created, nodeMeta ?? null);
        parentId = currentId;
        nodeId += 1;
        clock = created + 1;
        return created;
      };

      appendNode({
        message_id: crypto.randomUUID(),
        role: 'system',
        content: 'Imported portable session history.',
        metadata: {},
      });

      const compactSummary = context.sessionNotes?.compactSummary?.trim();
      if (compactSummary) {
        // Native Devin compaction (observed in real sessions.db): a system node
        // carrying "You are continuing work from a previous conversation
        // thread..." plus <summary> and <conversation_history> sections, a
        // history file under <cli>/summaries/, and column metadata
        // {"summarized_from": <nodeId>}.
        const summariesDir = path.join(path.dirname(dbPath), 'summaries');
        fs.mkdirSync(summariesDir, { recursive: true });
        const historyPath = path.join(summariesDir, `history_${sessionId}.md`);
        fs.writeFileSync(historyPath, context.markdown, { encoding: 'utf-8', flag: 'wx' });

        const historyXml = context.recentMessages
          .filter((m) => m.content.trim())
          .map((m) => `<${m.role}>\n${m.content}\n</${m.role}>`)
          .join('\n');
        const continuation =
          'You are continuing work from a previous conversation thread. Below is a summary of the previous conversation thread:\n' +
          `Full conversation history saved at ${historyPath}.\n` +
          'Summary:\n' +
          `<summary>\n${compactSummary}\n</summary>\n\n` +
          `<conversation_history>\n${historyXml}\n</conversation_history>`;
        appendNode(
          {
            message_id: crypto.randomUUID(),
            role: 'system',
            content: continuation,
            metadata: {},
          },
          undefined,
          JSON.stringify({ summarized_from: 1, num_tokens_preceding: null, is_system_prefix: null }),
        );
      }

      let reasoningEmitted = false;
      for (const msg of context.recentMessages) {
        if (msg.role === 'user') {
          if (!msg.content.trim()) continue;
          const created = appendNode(
            {
              message_id: crypto.randomUUID(),
              role: 'user',
              content: msg.content,
              metadata: { is_user_input: true },
            },
            msg.timestamp,
          );
          insertPrompt?.run(msg.content, created, sessionId);
          continue;
        }

        if (msg.role === 'assistant') {
          const toolCalls = (msg.toolCalls ?? []).map((call, index) => {
            const translated = translateToolCallForTarget(call, 'devin');
            return {
              id: call.id || `call_continues_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
              index,
              kind: 'function',
              name: translated.name,
              arguments: translated.arguments,
            };
          });
          let thinkingText = '';
          if (!reasoningEmitted && context.sessionNotes?.reasoning?.length) {
            reasoningEmitted = true;
            thinkingText = context.sessionNotes.reasoning.join('\n').trim();
          }
          if (!msg.content.trim() && toolCalls.length === 0 && !thinkingText) continue;

          appendNode(
            {
              message_id: crypto.randomUUID(),
              role: 'assistant',
              content: msg.content,
              thinking: thinkingText ? { thinking: thinkingText, signature: '' } : null,
              tool_calls: toolCalls,
              metadata: {},
            },
            msg.timestamp,
          );

          for (let i = 0; i < toolCalls.length; i += 1) {
            const orig = msg.toolCalls?.[i];
            if (!orig || orig.result === undefined) continue;
            appendNode(
              {
                message_id: crypto.randomUUID(),
                role: 'tool',
                content: orig.result,
                tool_call_id: toolCalls[i].id,
                tool_name: toolCalls[i].name,
                is_error: orig.success === false,
                metadata: {},
              },
              msg.timestamp,
            );
          }
        }
      }

      db.prepare('UPDATE sessions SET main_chain_id = ?, last_activity_at = ? WHERE id = ?').run(
        parentId,
        clock,
        sessionId,
      );
      db.exec('COMMIT;');
    } catch (err) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure if transaction already closed.
      }
      throw err;
    }
  } finally {
    db.close();
  }

  return { id: sessionId, path: dbPath };
}
