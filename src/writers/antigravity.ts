import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import type { SessionContext } from '../types/index.js';
import { homeDir } from '../utils/parser-helpers.js';
import type { NativeWriteResult } from './jcode.js';
import { translateToolCallForTarget } from './tool-translator.js';

function getAntigravityCliConversationsDir(): string {
  const explicit = process.env.ANTIGRAVITY_CLI_HOME?.trim();
  const base = explicit ? path.resolve(explicit) : path.join(homeDir(), '.gemini', 'antigravity-cli');
  return path.join(base, 'conversations');
}

function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function fieldVarint(fieldNum: number, value: number): Buffer {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(value)]);
}

function fieldBytes(fieldNum: number, data: Buffer): Buffer {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(data.length), data]);
}

function fieldText(fieldNum: number, text: string): Buffer {
  return fieldBytes(fieldNum, Buffer.from(text, 'utf-8'));
}

function openSqliteSync(dbPath: string): {
  exec(sql: string): void;
  prepare(sql: string): { run(...params: unknown[]): void };
  close(): void;
} {
  const req = createRequire(import.meta.url);
  const { DatabaseSync } = req('node:sqlite') as {
    DatabaseSync: new (
      p: string,
    ) => {
      exec(sql: string): void;
      prepare(sql: string): { run(...params: unknown[]): void };
      close(): void;
    };
  };
  return new DatabaseSync(dbPath);
}

function readDefaultProjectId(baseDir: string): string {
  const projectFile = path.join(baseDir, 'cache', 'default_project_id.txt');
  try {
    if (fs.existsSync(projectFile)) {
      const value = fs.readFileSync(projectFile, 'utf-8').trim();
      if (value) return value;
    }
  } catch {
    // Fall back to default-cli-project.
  }
  return 'default-cli-project';
}

function buildWorkspaceEntry(workspaceUri: string, branch?: string): Buffer {
  const parts: Buffer[] = [fieldText(1, workspaceUri), fieldText(2, workspaceUri), fieldBytes(3, Buffer.alloc(0))];
  if (branch?.trim()) {
    parts.push(fieldText(4, branch.trim()));
  }
  return Buffer.concat(parts);
}

/**
 * Update cache/last_conversations.json so `agy --continue` in `cwd` opens the
 * brand-new native conversation instead of falling back to another/global session.
 * Preserves existing key casing on Windows to avoid duplicate entries.
 */
function updateLastConversationsCache(baseDir: string, cwd: string, conversationId: string): void {
  const cacheDir = path.join(baseDir, 'cache');
  const cachePath = path.join(cacheDir, 'last_conversations.json');
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    let map: Record<string, string> = {};
    if (fs.existsSync(cachePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf-8')) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          map = { ...(parsed as Record<string, string>) };
        }
      } catch {
        // Ignore malformed cache file and rewrite with valid object.
      }
    }
    let key = cwd;
    if (process.platform === 'win32') {
      const lower = cwd.toLowerCase();
      const existingKey = Object.keys(map).find((k) => k.toLowerCase() === lower);
      if (existingKey) key = existingKey;
    }
    map[key] = conversationId;
    const tmpPath = `${cachePath}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(map, null, 2)}\n`, { encoding: 'utf-8', flag: 'wx' });
    fs.renameSync(tmpPath, cachePath);
  } catch {
    // Best-effort cache update; leave the standalone DB intact.
  }
}

/**
 * Create a brand-new standalone Antigravity CLI conversation SQLite DB
 * under $ANTIGRAVITY_CLI_HOME/conversations/<uuid>.db.
 * Schema & protobuf wire encoding for Antigravity CLI 1.6.x.
 * Inserts the new conversation's summary row into conversation_summaries.db
 * and updates cache/last_conversations.json so `agy --continue` resolves in `cwd`.
 */
export function writeAntigravityNativeSession(context: SessionContext): NativeWriteResult {
  const conversationsDir = getAntigravityCliConversationsDir();
  const baseDir = path.dirname(conversationsDir);
  fs.mkdirSync(conversationsDir, { recursive: true });

  const cwd = path.resolve(context.session.cwd || process.cwd());
  const workspaceUri = `file:///${cwd.replace(/\\/g, '/').replace(/^\/+/, '')}`;
  const projectId = readDefaultProjectId(baseDir);
  const wsEntry = buildWorkspaceEntry(workspaceUri, context.session.branch);

  const conversationId = crypto.randomUUID();
  let trajectoryId = crypto.randomUUID();
  while (trajectoryId === conversationId) trajectoryId = crypto.randomUUID();

  const dbPath = path.join(conversationsDir, `${conversationId}.db`);
  if (fs.existsSync(dbPath)) {
    throw new Error(`Antigravity conversation DB already exists: ${dbPath}`);
  }

  const db = openSqliteSync(dbPath);
  try {
    db.exec(`
      PRAGMA user_version = 1;
      CREATE TABLE trajectory_meta (
        trajectory_id text, cascade_id text, trajectory_type integer, source integer,
        PRIMARY KEY (trajectory_id)
      );
      CREATE TABLE steps (
        idx integer, step_type integer NOT NULL DEFAULT 0,
        status integer NOT NULL DEFAULT 0,
        has_subtrajectory numeric NOT NULL DEFAULT false,
        metadata blob, error_details blob, permissions blob, task_details blob,
        render_info blob, step_payload blob,
        step_format integer NOT NULL DEFAULT 0,
        PRIMARY KEY (idx)
      );
      CREATE INDEX idx_steps_status ON steps(status);
      CREATE INDEX idx_steps_step_type ON steps(step_type);
      CREATE TABLE gen_metadata (
        idx integer, data blob, size integer NOT NULL DEFAULT 0, PRIMARY KEY (idx)
      );
      CREATE TABLE executor_metadata (idx integer, data blob, PRIMARY KEY (idx));
      CREATE TABLE parent_references (idx integer, data blob, PRIMARY KEY (idx));
      CREATE TABLE trajectory_metadata_blob (
        id text DEFAULT "main", data blob, PRIMARY KEY (id)
      );
      CREATE TABLE battle_mode_infos (idx integer, data blob, PRIMARY KEY (idx));
    `);

    db.prepare('INSERT INTO trajectory_meta VALUES(?,?,4,17)').run(trajectoryId, conversationId);

    const insertStep = db.prepare(
      'INSERT INTO steps(idx,step_type,status,has_subtrajectory,metadata,step_payload,step_format) VALUES(?,?,?,0,?,?,0)',
    );

    let idx = 0;
    const emitStep = (
      stepType: number,
      payloadField: number,
      nativePayload: Buffer,
      options?: { status?: number; metadataPrefix?: Buffer },
    ): void => {
      const ref = Buffer.concat([fieldText(1, trajectoryId), fieldVarint(2, idx), fieldText(4, conversationId)]);
      const metadata = Buffer.concat([options?.metadataPrefix ?? Buffer.alloc(0), fieldBytes(20, ref)]);
      const status = options?.status ?? 3;
      const outer = Buffer.concat([
        fieldVarint(1, stepType),
        fieldVarint(4, status),
        fieldBytes(5, metadata),
        fieldBytes(payloadField, nativePayload),
      ]);
      insertStep.run(idx, stepType, status, metadata, outer);
      idx += 1;
    };

    const compactSummary = context.sessionNotes?.compactSummary?.trim();
    if (compactSummary) {
      // Native compaction record (verified in agy 1.6.x conversation DBs):
      // step_type 23, status 3, payload field 30 = CompactionStep
      // {5: "<summary>…</summary>", 12: own step idx, 11: previous compaction idx}.
      const compactionPayload = Buffer.concat([
        fieldText(5, `<summary>\n${compactSummary}\n</summary>`),
        fieldVarint(12, idx),
      ]);
      emitStep(23, 30, compactionPayload);
    }

    let reasoningEmitted = false;
    for (const msg of context.recentMessages) {
      if (msg.role === 'user') {
        if (!msg.content.trim()) continue;
        emitStep(14, 19, fieldText(2, msg.content));
        continue;
      }

      let thinkingText = '';
      if (!reasoningEmitted && context.sessionNotes?.reasoning?.length) {
        reasoningEmitted = true;
        thinkingText = context.sessionNotes.reasoning.join('\n').trim();
      }
      const toolCalls = msg.toolCalls ?? [];
      if (!msg.content.trim() && !thinkingText && toolCalls.length === 0) continue;

      // Translate tool calls into Antigravity's native dialect (run_command,
      // read_file, edit_file, … with native arg keys like CommandLine/Path) so
      // the agy UI renders them as real tool calls instead of unknown names.
      // Unknown/MCP tools pass through verbatim.
      const emittedCalls = toolCalls.map((tc) => {
        const translated = translateToolCallForTarget(tc, 'antigravity');
        return {
          callId: tc.id || `call_${crypto.randomBytes(6).toString('hex')}`,
          name: translated.name,
          args: translated.arguments,
          result: tc.result,
          success: tc.success,
        };
      });

      const parts: Buffer[] = [];
      if (msg.content.trim()) parts.push(fieldText(1, msg.content));
      if (thinkingText) parts.push(fieldText(3, thinkingText));
      parts.push(fieldText(6, crypto.randomUUID()));
      for (const call of emittedCalls) {
        const toolEntry = Buffer.concat([
          fieldText(1, call.callId),
          fieldText(2, call.name),
          fieldText(3, JSON.stringify(call.args)),
        ]);
        parts.push(fieldBytes(7, toolEntry));
      }
      emitStep(15, 20, Buffer.concat(parts));

      for (const call of emittedCalls) {
        if (call.result === undefined) continue;
        const genericParts: Buffer[] = [];
        for (const [k, v] of Object.entries(call.args)) {
          genericParts.push(
            fieldBytes(
              1,
              Buffer.concat([fieldText(1, k), fieldText(2, typeof v === 'string' ? v : JSON.stringify(v))]),
            ),
          );
        }
        const linkage = Buffer.concat([fieldText(1, 'continues_call_id'), fieldText(2, call.callId)]);
        genericParts.push(fieldBytes(2, Buffer.concat([fieldText(1, call.result), fieldBytes(2, linkage)])));
        const nativeCall = Buffer.concat([
          fieldText(1, call.callId),
          fieldText(2, call.name),
          fieldText(3, JSON.stringify(call.args)),
        ]);
        emitStep(132, 140, Buffer.concat(genericParts), {
          status: call.success === false ? 7 : 3,
          metadataPrefix: fieldBytes(4, nativeCall),
        });
      }
    }

    const createdSec = Math.floor((context.session.createdAt?.getTime() ?? Date.now()) / 1000);
    const trajMeta = Buffer.concat([
      fieldBytes(1, wsEntry),
      fieldBytes(2, fieldVarint(1, createdSec)),
      fieldText(3, crypto.randomUUID()),
      fieldText(6, conversationId),
      fieldText(7, workspaceUri),
      fieldText(18, projectId),
      fieldVarint(25, 1),
    ]);
    db.prepare("INSERT INTO trajectory_metadata_blob(id,data) VALUES('main',?)").run(trajMeta);
  } finally {
    db.close();
  }

  // Register the brand-new conversation in conversation_summaries.db so `agy --resume <id>` discovers it.
  // Strictly INSERT of the new UUID only — never modifies or deletes any existing row.
  const summaryDbPath = path.join(baseDir, 'conversation_summaries.db');
  if (fs.existsSync(summaryDbPath)) {
    const createdSec = Math.floor((context.session.createdAt?.getTime() ?? Date.now()) / 1000);
    const updatedSec = Math.floor((context.session.updatedAt?.getTime() ?? Date.now()) / 1000);
    const updatedAt = context.session.updatedAt ?? new Date();
    const lastModified = `${updatedAt.toISOString().replace('T', ' ').replace('Z', '')}0000+00:00`;
    const title = (context.session.summary || `Handoff from ${context.session.source}`).slice(0, 120);
    const firstUser = context.recentMessages.find((m) => m.role === 'user')?.content?.trim() ?? '';
    const preview = firstUser.slice(0, 200);
    const lastUserIdx = Math.max(
      0,
      context.recentMessages.reduce((acc, m, i) => (m.role === 'user' ? i : acc), -1),
    );
    const stepCount =
      (context.sessionNotes?.compactSummary?.trim() ? 1 : 0) +
      context.recentMessages.reduce((sum, m) => {
        if (m.role === 'user') return sum + (m.content.trim() ? 1 : 0);
        const toolResults = (m.toolCalls ?? []).filter((tc) => tc.result !== undefined).length;
        const hasBody = Boolean(m.content.trim() || (m.toolCalls ?? []).length > 0);
        return sum + (hasBody ? 1 : 0) + toolResults;
      }, 0);

    const trajMetaForSummary = Buffer.concat([
      fieldBytes(1, wsEntry),
      fieldBytes(2, fieldVarint(1, createdSec)),
      fieldText(3, crypto.randomUUID()),
      fieldText(6, conversationId),
      fieldText(7, workspaceUri),
      fieldText(18, projectId),
      fieldVarint(25, 1),
    ]);
    const rawSummary = Buffer.concat([
      fieldText(1, title),
      fieldVarint(2, stepCount),
      fieldBytes(3, fieldVarint(1, updatedSec)),
      fieldText(4, trajectoryId),
      fieldVarint(5, 1),
      fieldBytes(7, fieldVarint(1, createdSec)),
      fieldBytes(9, wsEntry),
      fieldBytes(10, fieldVarint(1, updatedSec)),
      fieldBytes(15, fieldText(1, title)),
      fieldVarint(16, Math.max(0, lastUserIdx)),
      fieldBytes(17, trajMetaForSummary),
      fieldVarint(22, 4),
      fieldVarint(28, 4),
    ]);

    const summaryDb = openSqliteSync(summaryDbPath);
    try {
      summaryDb.exec('PRAGMA busy_timeout = 3000;');
      summaryDb
        .prepare(
          `INSERT INTO conversation_summaries (
            conversation_id, title, preview, step_count, last_modified_time,
            workspace_uris, status, source, project_id,
            last_user_input_time, last_user_input_step_index, app_data_dir, raw_summary
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          conversationId,
          title,
          preview,
          stepCount,
          lastModified,
          JSON.stringify([workspaceUri]),
          'CASCADE_RUN_STATUS_IDLE',
          '',
          projectId,
          lastModified,
          lastUserIdx,
          'antigravity-cli',
          rawSummary,
        );
    } catch {
      // Summary DB may be locked or use an unexpected schema version; leave the standalone DB intact.
    } finally {
      summaryDb.close();
    }

    // Register the new summary entry in jetbox_summaries_proto.pb (outer field 1: {1: conversationId, 2: rawSummary})
    // required for cold discovery in Antigravity CLI 1.4.12+ / 1.6.x. Preserves all existing bytes verbatim.
    const pbPath = path.join(baseDir, 'jetbox_summaries_proto.pb');
    try {
      const existing = fs.existsSync(pbPath) ? fs.readFileSync(pbPath) : Buffer.alloc(0);
      const mapEntry = Buffer.concat([fieldText(1, conversationId), fieldBytes(2, rawSummary)]);
      const next = Buffer.concat([existing, fieldBytes(1, mapEntry)]);
      const tmpPath = `${pbPath}.${crypto.randomUUID()}.tmp`;
      fs.writeFileSync(tmpPath, next, { flag: 'wx' });
      fs.renameSync(tmpPath, pbPath);
    } catch {
      // Best-effort cache append; leave the standalone DB and summary row intact.
    }
  }

  updateLastConversationsCache(baseDir, cwd, conversationId);

  return { id: conversationId, path: dbPath };
}
