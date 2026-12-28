/**
 * Remove synthetic native smoke-test sessions created by scripts/test-native-writers.ts.
 *
 * Reads ~/.continues/native-test-manifest.json and removes ONLY those exact
 * files, directories, or SQLite rows. Never modifies existing user sessions.
 *
 * Usage:
 *   bun run scripts/clean-native-tests.ts
 */

import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import type { NativeTestManifestEntry } from './test-native-writers.js';

const MANIFEST_PATH = path.join(os.homedir(), '.continues', 'native-test-manifest.json');

function openSqliteSync(dbPath: string): {
  exec(sql: string): void;
  prepare(sql: string): { run(...params: unknown[]): void; all(...params: unknown[]): unknown[] };
  close(): void;
} {
  const req = createRequire(import.meta.url);
  const { DatabaseSync } = req('node:sqlite') as {
    DatabaseSync: new (p: string) => {
      exec(sql: string): void;
      prepare(sql: string): { run(...params: unknown[]): void; all(...params: unknown[]): unknown[] };
      close(): void;
    };
  };
  return new DatabaseSync(dbPath);
}

function stripProtobufEntry(pbPath: string, conversationId: string): void {
  if (!fs.existsSync(pbPath)) return;
  const pb = fs.readFileSync(pbPath);
  const needle = Buffer.from(conversationId, 'utf-8');
  if (!pb.includes(needle)) return;

  const kept: Buffer[] = [];
  let off = 0;
  let removed = 0;
  while (off < pb.length) {
    const start = off;
    let key = 0;
    let shift = 0;
    while (off < pb.length) {
      const b = pb[off++];
      key |= (b & 0x7f) << shift;
      if (!(b & 0x80)) break;
      shift += 7;
    }
    if ((key & 7) !== 2) return;
    let len = 0;
    let lshift = 0;
    while (off < pb.length) {
      const b = pb[off++];
      len |= (b & 0x7f) << lshift;
      if (!(b & 0x80)) break;
      lshift += 7;
    }
    const end = off + len;
    if (end > pb.length) return;
    const chunk = pb.subarray(start, end);
    if (chunk.includes(needle)) {
      removed += 1;
    } else {
      kept.push(Buffer.from(chunk));
    }
    off = end;
  }

  if (removed > 0) {
    const tmp = `${pbPath}.clean.tmp`;
    fs.writeFileSync(tmp, Buffer.concat(kept));
    fs.renameSync(tmp, pbPath);
    console.log(`Stripped ${removed} entry for ${conversationId} from ${pbPath}`);
  }
}

function removeEntry(entry: NativeTestManifestEntry): void {
  const { target, id, path: p } = entry;

  if (target === 'opencode' && p.endsWith('.db') && fs.existsSync(p)) {
    const db = openSqliteSync(p);
    try {
      db.exec('PRAGMA busy_timeout = 3000;');
      const tables = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
          (r) => r.name,
        ),
      );
      if (tables.has('session_part')) db.prepare('DELETE FROM session_part WHERE session_id = ?').run(id);
      if (tables.has('session_message')) db.prepare('DELETE FROM session_message WHERE session_id = ?').run(id);
      if (tables.has('session_v2')) db.prepare('DELETE FROM session_v2 WHERE id = ?').run(id);
      if (tables.has('part')) db.prepare('DELETE FROM part WHERE session_id = ?').run(id);
      if (tables.has('message')) db.prepare('DELETE FROM message WHERE session_id = ?').run(id);
      if (tables.has('session')) db.prepare('DELETE FROM session WHERE id = ?').run(id);
      console.log(`Removed OpenCode DB session: ${id}`);
    } finally {
      db.close();
    }
    return;
  }

  if (target === 'antigravity') {
    for (const suffix of ['', '-wal', '-shm']) {
      const candidate = `${p}${suffix}`;
      if (fs.existsSync(candidate)) {
        fs.rmSync(candidate, { force: true });
        console.log(`Removed Antigravity file: ${candidate}`);
      }
    }
    const baseDir = path.dirname(path.dirname(p));
    const annPath = path.join(baseDir, 'annotations', `${id}.pbtxt`);
    if (fs.existsSync(annPath)) {
      fs.rmSync(annPath, { force: true });
      console.log(`Removed Antigravity annotation: ${annPath}`);
    }
    const summaryDbPath = path.join(baseDir, 'conversation_summaries.db');
    if (fs.existsSync(summaryDbPath)) {
      const db = openSqliteSync(summaryDbPath);
      try {
        db.exec('PRAGMA busy_timeout = 3000;');
        db.prepare('DELETE FROM conversation_summaries WHERE conversation_id = ?').run(id);
        console.log(`Removed Antigravity summary row: ${id}`);
      } finally {
        db.close();
      }
    }
    stripProtobufEntry(path.join(baseDir, 'jetbox_summaries_proto.pb'), id);
    const lastConvPath = path.join(baseDir, 'cache', 'last_conversations.json');
    if (fs.existsSync(lastConvPath)) {
      try {
        const map = JSON.parse(fs.readFileSync(lastConvPath, 'utf8')) as Record<string, string>;
        let changed = false;
        for (const [k, v] of Object.entries(map)) {
          if (v === id) {
            if (entry.previousLastConversation && entry.previousLastConversation.key === k) {
              map[k] = entry.previousLastConversation.id;
            } else {
              delete map[k];
            }
            changed = true;
          }
        }
        if (changed) {
          const tmp = `${lastConvPath}.clean.tmp`;
          fs.writeFileSync(tmp, `${JSON.stringify(map, null, 2)}\n`, 'utf8');
          fs.renameSync(tmp, lastConvPath);
          console.log(`Restored Antigravity last_conversations.json for ${id}`);
        }
      } catch {
        // Ignore malformed cache file.
      }
    }
    return;
  }

  if (target === 'devin' && p.endsWith('sessions.db') && fs.existsSync(p)) {
    const db = openSqliteSync(p);
    try {
      db.exec('PRAGMA busy_timeout = 3000;');
      const tables = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
          (r) => r.name,
        ),
      );
      if (tables.has('tool_call_state')) db.prepare('DELETE FROM tool_call_state WHERE session_id = ?').run(id);
      if (tables.has('rendered_commits')) db.prepare('DELETE FROM rendered_commits WHERE session_id = ?').run(id);
      if (tables.has('prompt_history')) db.prepare('DELETE FROM prompt_history WHERE session_id = ?').run(id);
      if (tables.has('message_nodes')) db.prepare('DELETE FROM message_nodes WHERE session_id = ?').run(id);
      if (tables.has('sessions')) db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
      console.log(`Removed Devin DB session: ${id}`);
    } finally {
      db.close();
    }
    return;
  }

  if (target === 'agentty' && p.endsWith('.jsonl')) {
    const base = p.slice(0, -'.jsonl'.length);
    for (const ext of ['.jsonl', '.jsonl.lock', '.meta.json', '.ofs']) {
      const candidate = `${base}${ext}`;
      if (fs.existsSync(candidate)) {
        fs.rmSync(candidate, { force: true });
        console.log(`Removed ${candidate}`);
      }
    }
    return;
  }

  if (target === 'mistral-vibe') {
    const dir = path.basename(p).endsWith('.json') || path.basename(p).endsWith('.jsonl') ? path.dirname(p) : p;
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      console.log(`Removed Vibe session dir: ${dir}`);
    }
    const indexPath = path.join(path.dirname(dir), '.session-index.json');
    if (fs.existsSync(indexPath)) {
      const idx = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as {
        entries?: Array<{ session_id?: string }>;
      };
      if (Array.isArray(idx.entries)) {
        const before = idx.entries.length;
        idx.entries = idx.entries.filter((e) => e.session_id !== id);
        if (idx.entries.length !== before) {
          fs.writeFileSync(indexPath, JSON.stringify(idx));
          console.log(`Removed Vibe index entry: ${id}`);
        }
      }
    }
    return;
  }

  if (target === 'freebuff') {
    if (fs.existsSync(p)) {
      fs.rmSync(p, { recursive: true, force: true });
      console.log(`Removed Freebuff chat dir: ${p}`);
    }
    return;
  }

  if (fs.existsSync(p)) {
    fs.rmSync(p, { recursive: true, force: true });
    console.log(`Removed ${p}`);
  }
}

function loadManifest(raw: unknown): NativeTestManifestEntry[] {
  if (Array.isArray(raw)) return raw as NativeTestManifestEntry[];
  if (raw && typeof raw === 'object' && Array.isArray((raw as { sessions?: unknown[] }).sessions)) {
    return ((raw as { sessions: Array<{ tool: string; id: string; path: string }> }).sessions).map((s) => ({
      target: s.tool as NativeTestManifestEntry['target'],
      id: s.id,
      path: s.path,
      createdAt: '',
    }));
  }
  return [];
}

if (!fs.existsSync(MANIFEST_PATH)) {
  console.log(`No manifest found at ${MANIFEST_PATH}. Nothing to clean.`);
} else {
  const entries = loadManifest(JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')));
  for (const entry of entries) {
    try {
      removeEntry(entry);
    } catch (err) {
      console.error(`Failed to remove ${entry.target} (${entry.id}): ${(err as Error).message}`);
      process.exitCode = 1;
    }
  }
  fs.rmSync(MANIFEST_PATH, { force: true });
  console.log(`Cleaned ${entries.length} test session(s) and removed ${MANIFEST_PATH}.`);
}
