import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import type { SessionContext } from '../types/index.js';
import { homeDir } from '../utils/parser-helpers.js';
import type { NativeWriteResult } from './jcode.js';
import { translateToolCallForTarget } from './tool-translator.js';

interface SqliteStatement {
  run(...params: unknown[]): void;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

function getOpenCodeBaseDir(): string {
  const xdg = process.env.XDG_DATA_HOME?.trim();
  const base = xdg ? path.resolve(xdg) : path.join(homeDir(), '.local', 'share');
  return path.join(base, 'opencode');
}

function getOpenCodeStorageDir(): string {
  return path.join(getOpenCodeBaseDir(), 'storage');
}

function getOpenCodeDbPath(): string {
  const explicit = process.env.OPENCODE_DB?.trim();
  if (explicit) return path.resolve(explicit);
  return path.join(getOpenCodeBaseDir(), 'opencode.db');
}

function openSqliteSync(dbPath: string): SqliteDb {
  const req = createRequire(import.meta.url);
  const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string) => SqliteDb };
  return new DatabaseSync(dbPath);
}

function projectIdForCwd(cwd: string): string {
  return `proj_${crypto
    .createHash('sha1')
    .update(path.resolve(cwd || process.cwd()))
    .digest('hex')
    .slice(0, 12)}`;
}

function insertIntoSqlite(dbPath: string, context: SessionContext, sessionId: string, cwd: string): boolean {
  const db = openSqliteSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 3000;');
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
        (r) => r.name,
      ),
    );
    const hasV2 = tables.has('session_v2') && tables.has('session_message');
    const hasV1 = tables.has('session') && tables.has('message') && tables.has('part');
    if (!hasV2 && !hasV1) return false;

    const now = Date.now();
    const created = context.session.createdAt?.getTime() ?? now;
    const title = context.session.summary || `Handoff from ${context.session.source}`;
    const slug = `handoff-${sessionId.slice(4, 12)}`;
    let projectId = projectIdForCwd(cwd);
    if (tables.has('project')) {
      const normalizedCwd = cwd.replace(/\\/g, '/');
      const existing = db
        .prepare('SELECT id FROM project WHERE worktree = ? OR worktree = ? LIMIT 1')
        .get(cwd, normalizedCwd) as { id?: string } | undefined;
      if (existing?.id) {
        projectId = existing.id;
      } else {
        const projCols = new Set(
          (db.prepare('PRAGMA table_info(project)').all() as Array<{ name: string }>).map((c) => c.name),
        );
        if (projCols.has('time_created') && projCols.has('time_updated') && projCols.has('sandboxes')) {
          db.prepare(
            'INSERT OR IGNORE INTO project (id, worktree, time_created, time_updated, sandboxes) VALUES (?, ?, ?, ?, ?)',
          ).run(projectId, normalizedCwd, created, now, '[]');
        } else {
          db.prepare('INSERT OR IGNORE INTO project (id, worktree) VALUES (?, ?)').run(projectId, cwd);
        }
      }
    }

    if (hasV2) {
      const normalizedDir = cwd.replace(/\\/g, '/');
      const lastTs =
        context.recentMessages.reduce((acc, m, idx) => Math.max(acc, m.timestamp?.getTime() ?? now + idx), now) || now;
      db.prepare(
        `INSERT INTO session_v2 (
          id, project_id, slug, directory, title, version,
          summary_additions, summary_deletions, summary_files,
          time_created, time_updated, time_idle, idle_outcome
        ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?, 'succeeded')`,
      ).run(sessionId, projectId, slug, normalizedDir, title, '2.6.7', created, lastTs, lastTs);

      const msgCols = new Set(
        (db.prepare('PRAGMA table_info(session_message)').all() as Array<{ name: string }>).map((c) => c.name),
      );
      const hasTimeUpdated = msgCols.has('time_updated');
      const hasSessionPart = tables.has('session_part');
      const insertMsg = hasTimeUpdated
        ? db.prepare(
            'INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)',
          )
        : db.prepare(
            'INSERT INTO session_message (id, session_id, type, seq, time_created, data) VALUES (?, ?, ?, ?, ?, ?)',
          );
      const insertPart = hasSessionPart
        ? db.prepare(
            'INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          )
        : null;

      let seq = 1;
      const modelId = context.session.model ?? 'big-pickle';
      const providerId = context.session.model ? 'anthropic' : 'opencode';

      const compactSummary = context.sessionNotes?.compactSummary?.trim();
      if (compactSummary) {
        const cmpId = `msg_${created.toString(16)}${crypto.randomBytes(4).toString('hex')}`;
        const cmpPayload = JSON.stringify({
          time: { created },
          status: 'completed',
          reason: 'auto',
          model: { id: modelId, providerID: providerId },
          summary: compactSummary,
          recent: '',
        });
        if (hasTimeUpdated) {
          insertMsg.run(cmpId, sessionId, 'compaction', seq, created, created, cmpPayload);
        } else {
          insertMsg.run(cmpId, sessionId, 'compaction', seq, created, cmpPayload);
        }
        seq += 1;
      }

      let reasoningEmitted = false;
      for (let i = 0; i < context.recentMessages.length; i += 1) {
        const msg = context.recentMessages[i];
        const msgId = `msg_${(now + i).toString(16)}${crypto.randomBytes(4).toString('hex')}`;
        const ts = msg.timestamp?.getTime() ?? now + i;
        const assistantParts: Array<{ type: string; callId: string | null; data: string }> = [];

        if (msg.role === 'assistant') {
          if (!reasoningEmitted && context.sessionNotes?.reasoning?.length) {
            reasoningEmitted = true;
            for (const thought of context.sessionNotes.reasoning) {
              if (thought.trim()) {
                assistantParts.push({
                  type: 'reasoning',
                  callId: null,
                  data: JSON.stringify({
                    type: 'reasoning',
                    text: thought.trim(),
                    time: { created: ts, completed: ts },
                  }),
                });
              }
            }
          }
          if (msg.content.trim()) {
            assistantParts.push({
              type: 'text',
              callId: null,
              data: JSON.stringify({ type: 'text', text: msg.content }),
            });
          }
          for (const tc of msg.toolCalls ?? []) {
            const translated = translateToolCallForTarget(tc, 'opencode');
            const callId = translated.id || `call_${crypto.randomBytes(6).toString('hex')}`;
            const status = translated.success === false ? 'error' : 'completed';
            const state: Record<string, unknown> =
              status === 'error'
                ? {
                    status: 'error',
                    input: translated.arguments,
                    error: { type: 'ToolError', message: translated.result ?? 'Tool error' },
                  }
                : {
                    status: 'completed',
                    input: translated.arguments,
                    content: [{ type: 'text', text: translated.result ?? '' }],
                  };
            assistantParts.push({
              type: 'tool',
              callId,
              data: JSON.stringify({
                type: 'tool',
                id: callId,
                name: translated.name,
                state,
                time: { created: ts, completed: ts },
              }),
            });
          }
        }

        const payload =
          msg.role === 'user'
            ? JSON.stringify({
                time: { created: ts },
                text: msg.content,
                files: [],
                agents: [],
              })
            : JSON.stringify({
                time: { created: ts, firstToken: ts, streamed: ts, completed: ts },
                agent: 'build',
                model: {
                  id: modelId,
                  providerID: providerId,
                  variant: 'default',
                },
                content: insertPart ? [] : assistantParts.map((p) => JSON.parse(p.data) as unknown),
                finish: 'stop',
                rawFinish: 'stop',
                cost: 0,
                tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              });
        if (hasTimeUpdated) {
          insertMsg.run(msgId, sessionId, msg.role, seq, ts, ts, payload);
        } else {
          insertMsg.run(msgId, sessionId, msg.role, seq, ts, payload);
        }
        if (insertPart && msg.role === 'assistant') {
          for (let ord = 0; ord < assistantParts.length; ord += 1) {
            const part = assistantParts[ord];
            insertPart.run(msgId, sessionId, ord, part.type, part.callId, ts, ts, part.data);
          }
        }
        seq += 1;
      }

      if (context.recentMessages.length > 0) {
        const idleId = `msg_${(lastTs + 1).toString(16)}${crypto.randomBytes(4).toString('hex')}`;
        const idlePayload = JSON.stringify({ time: { created: lastTs + 1 }, outcome: 'succeeded' });
        if (hasTimeUpdated) {
          insertMsg.run(idleId, sessionId, 'idle', seq, lastTs + 1, lastTs + 1, idlePayload);
        } else {
          insertMsg.run(idleId, sessionId, 'idle', seq, lastTs + 1, idlePayload);
        }
      }
      return true;
    }

    db.prepare(
      `INSERT INTO session (
        id, project_id, slug, directory, title, version,
        summary_additions, summary_deletions, summary_files,
        time_created, time_updated
      ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?)`,
    ).run(sessionId, projectId, slug, cwd, title, '1.17.20', created, now);

    const insertMsg = db.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)');
    const insertPart = db.prepare(
      'INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?, ?, ?, ?, ?)',
    );
    for (let i = 0; i < context.recentMessages.length; i += 1) {
      const msg = context.recentMessages[i];
      const msgId = `msg_${(now + i).toString(16)}${crypto.randomBytes(4).toString('hex')}`;
      const partId = `prt_${(now + i).toString(16)}${crypto.randomBytes(4).toString('hex')}`;
      const ts = msg.timestamp?.getTime() ?? now + i;
      insertMsg.run(
        msgId,
        sessionId,
        ts,
        JSON.stringify({
          role: msg.role,
          time: { created: ts, ...(msg.role === 'assistant' ? { completed: ts } : {}) },
          ...(msg.role === 'assistant' ? { modelID: context.session.model ?? 'unknown', providerID: 'anthropic' } : {}),
        }),
      );
      insertPart.run(
        partId,
        msgId,
        sessionId,
        ts,
        JSON.stringify({
          id: partId,
          sessionID: sessionId,
          messageID: msgId,
          type: 'text',
          text: msg.content,
        }),
      );
    }
    return true;
  } finally {
    db.close();
  }
}

/**
 * Create a brand-new OpenCode session.
 * Inserts strictly a new session row into opencode.db (v2 or v1 schema) when present;
 * otherwise creates legacy JSON files under ~/.local/share/opencode/storage/.
 * Never modifies or deletes existing sessions.
 */
export function writeOpenCodeNativeSession(context: SessionContext): NativeWriteResult {
  const cwd = path.resolve(context.session.cwd || process.cwd());
  const now = Date.now();
  const sessionId = `ses_${now.toString(16)}${crypto.randomBytes(6).toString('hex')}`;

  const dbPath = getOpenCodeDbPath();
  if (fs.existsSync(dbPath)) {
    const inserted = insertIntoSqlite(dbPath, context, sessionId, cwd);
    if (inserted) {
      return { id: sessionId, path: dbPath };
    }
  }

  const storageDir = getOpenCodeStorageDir();
  const projectId = projectIdForCwd(cwd);
  const sessionDir = path.join(storageDir, 'session', projectId);
  const messageDir = path.join(storageDir, 'message', sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.mkdirSync(messageDir, { recursive: true });

  const title = context.session.summary || `Handoff from ${context.session.source}`;
  fs.writeFileSync(
    path.join(sessionDir, `${sessionId}.json`),
    JSON.stringify(
      {
        id: sessionId,
        slug: `handoff-${sessionId.slice(4, 12)}`,
        version: '1.17.20',
        projectID: projectId,
        directory: cwd,
        title,
        time: { created: context.session.createdAt?.getTime() ?? now, updated: now },
      },
      null,
      2,
    ),
    { encoding: 'utf-8', flag: 'wx' },
  );

  for (let i = 0; i < context.recentMessages.length; i += 1) {
    const msg = context.recentMessages[i];
    const msgId = `msg_${(now + i).toString(16)}${crypto.randomBytes(4).toString('hex')}`;
    const partId = `prt_${(now + i).toString(16)}${crypto.randomBytes(4).toString('hex')}`;
    const ts = msg.timestamp?.getTime() ?? now + i;

    fs.writeFileSync(
      path.join(messageDir, `${msgId}.json`),
      JSON.stringify({
        id: msgId,
        sessionID: sessionId,
        role: msg.role,
        time: { created: ts, ...(msg.role === 'assistant' ? { completed: ts } : {}) },
        ...(msg.role === 'assistant' ? { modelID: context.session.model ?? 'unknown', providerID: 'anthropic' } : {}),
      }),
      { encoding: 'utf-8', flag: 'wx' },
    );

    const partDir = path.join(storageDir, 'part', msgId);
    fs.mkdirSync(partDir, { recursive: true });
    fs.writeFileSync(
      path.join(partDir, `${partId}.json`),
      JSON.stringify({
        id: partId,
        sessionID: sessionId,
        messageID: msgId,
        type: 'text',
        text: msg.content,
      }),
      { encoding: 'utf-8', flag: 'wx' },
    );
  }

  return { id: sessionId, path: path.join(sessionDir, `${sessionId}.json`) };
}
