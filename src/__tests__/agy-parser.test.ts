import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { extractAgyContext, parseAgySessions } from '../parsers/agy.js';
import { adapters } from '../parsers/registry.js';

function createSummaryDb(
  dbPath: string,
  rows: Array<{
    id: string;
    title: string;
    preview?: string;
    stepCount?: number;
    lastModified: string;
    workspaceUris: string[];
    parentId?: string;
    nestingDepth?: number;
  }>,
): void {
  const require = createRequire(import.meta.url);
  const { DatabaseSync } = require('node:sqlite') as {
    DatabaseSync: new (
      location: string,
    ) => {
      exec: (sql: string) => void;
      prepare: (sql: string) => { run: (...args: unknown[]) => void };
      close: () => void;
    };
  };

  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY,
        title text NOT NULL DEFAULT "",
        preview text NOT NULL DEFAULT "",
        step_count integer NOT NULL DEFAULT 0,
        last_modified_time datetime NOT NULL,
        workspace_uris text NOT NULL,
        parent_conversation_id text NOT NULL DEFAULT "",
        nesting_depth integer NOT NULL DEFAULT 0
      )
    `);
    const stmt = db.prepare(`
      INSERT INTO conversation_summaries
        (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const r of rows) {
      stmt.run(
        r.id,
        r.title,
        r.preview ?? '',
        r.stepCount ?? 0,
        r.lastModified,
        JSON.stringify(r.workspaceUris),
        r.parentId ?? '',
        r.nestingDepth ?? 0,
      );
    }
  } finally {
    db.close();
  }
}

function writeTranscript(root: string, id: string, entries: unknown[]): string {
  const logsDir = path.join(root, 'brain', id, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const filePath = path.join(logsDir, 'transcript.jsonl');
  fs.writeFileSync(filePath, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  return filePath;
}

describe('agy parser', () => {
  let tmpDir: string;
  const origAgyHome = process.env.AGY_HOME;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'continues-agy-'));
    process.env.AGY_HOME = tmpDir;
  });

  afterEach(() => {
    if (origAgyHome === undefined) {
      delete process.env.AGY_HOME;
    } else {
      process.env.AGY_HOME = origAgyHome;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('registers agy adapter with expected CLI args', () => {
    const adapter = adapters.agy;
    expect(adapter).toBeDefined();
    expect(adapter.binaryName).toBe('agy');
    expect(adapter.crossToolArgs('handoff text', '/tmp')).toEqual(['-i', 'handoff text']);
    expect(
      adapter.nativeResumeArgs({
        id: 'conv-123',
        source: 'agy',
        cwd: '/tmp',
        lines: 1,
        bytes: 10,
        createdAt: new Date(),
        updatedAt: new Date(),
        originalPath: '/tmp/transcript.jsonl',
      }),
    ).toEqual(['-r', 'conv-123']);
  });

  it('discovers top-level sessions from DB + transcript and skips subagent children', async () => {
    const mainId = '11111111-1111-4111-8111-111111111111';
    const childId = '22222222-2222-4222-8222-222222222222';

    createSummaryDb(path.join(tmpDir, 'conversation_summaries.db'), [
      {
        id: mainId,
        title: 'Refactor auth middleware',
        stepCount: 12,
        lastModified: '2026-12-22 14:35:56.296864567+00:00',
        workspaceUris: ['file:///home/dev/project-alpha'],
      },
      {
        id: childId,
        title: 'Subagent research',
        stepCount: 4,
        lastModified: '2026-12-22 14:36:00.000000000+00:00',
        workspaceUris: ['file:///home/dev/project-alpha'],
        parentId: mainId,
        nestingDepth: 1,
      },
    ]);

    writeTranscript(tmpDir, mainId, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-22T14:10:00Z',
        content: 'Please refactor the auth middleware',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-22T14:10:05Z',
        model: 'gemini-4-neon-medium',
        tool_calls: [
          {
            name: 'edit_file',
            args: { Path: '"/home/dev/project-alpha/src/auth.ts"' },
          },
          {
            name: 'run_command',
            args: { CommandLine: '"npm test"' },
          },
        ],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-22T14:10:06Z',
        content: 'Edited file successfully',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        exit_code: 0,
        created_at: '2026-12-22T14:10:08Z',
        content: 'All tests passed',
      },
      {
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-22T14:10:10Z',
        model: 'gemini-4-neon-medium',
        content: 'Auth middleware refactored and tests pass.',
      },
    ]);

    writeTranscript(tmpDir, childId, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-22T14:11:00Z',
        content: 'Child prompt',
      },
    ]);

    const sessions = await parseAgySessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].id).toBe(mainId);
    expect(sessions[0].source).toBe('agy');
    expect(sessions[0].cwd).toBe('/home/dev/project-alpha');
    expect(sessions[0].summary).toBe('Refactor auth middleware');
    expect(sessions[0].model).toBe('gemini-4-neon-medium');

    const ctx = await extractAgyContext(sessions[0]);
    expect(ctx.recentMessages.length).toBeGreaterThanOrEqual(2);
    expect(ctx.filesModified).toContain('/home/dev/project-alpha/src/auth.ts');
    expect(ctx.markdown).toContain('Please refactor the auth middleware');
    expect(ctx.markdown).toContain('Auth middleware refactored and tests pass.');
  });

  it('falls back cleanly when conversation_summaries.db is absent', async () => {
    const id = '33333333-3333-4333-8333-333333333333';
    writeTranscript(tmpDir, id, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-22T14:00:00Z',
        content: 'Check nginx config',
      },
    ]);

    const sessions = await parseAgySessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].id).toBe(id);
    expect(sessions[0].summary).toBe('Check nginx config');
  });

  it('prefers annotation title over DB title and strips USER_REQUEST XML wrappers', async () => {
    const id = '44444444-4444-4444-8444-444444444444';
    createSummaryDb(path.join(tmpDir, 'conversation_summaries.db'), [
      {
        id,
        title: 'DB Auto Title',
        stepCount: 2,
        lastModified: '2026-12-22 15:00:00.000000000+00:00',
        workspaceUris: ['file:///home/dev/project-beta'],
      },
    ]);
    const annotationsDir = path.join(tmpDir, 'annotations');
    fs.mkdirSync(annotationsDir, { recursive: true });
    fs.writeFileSync(
      path.join(annotationsDir, `${id}.pbtxt`),
      'title:"User Renamed Session" last_user_view_time:{seconds:1797951113}\n',
      'utf8',
    );
    writeTranscript(tmpDir, id, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-22T15:00:00Z',
        content:
          '<USER_REQUEST>\nFix the TLS cipher suite\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-22T16:00:00+01:00.\n</ADDITIONAL_METADATA>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-22T15:00:05Z',
        content: 'Updated the TLS config.',
      },
    ]);

    const sessions = await parseAgySessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].summary).toBe('User Renamed Session');

    const ctx = await extractAgyContext(sessions[0]);
    expect(ctx.recentMessages[0].content).toBe('Fix the TLS cipher suite');
    expect(ctx.markdown).not.toContain('<USER_REQUEST>');
    expect(ctx.markdown).not.toContain('<ADDITIONAL_METADATA>');
  });

  it('handles empty primary transcript fallback, null JSON lines, and failed edits cleanly', async () => {
    const id = '55555555-5555-4555-8555-555555555555';
    const logsDir = path.join(tmpDir, 'brain', id, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    // Empty primary transcript should fall back to transcript_full.jsonl
    fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), '', 'utf8');
    fs.writeFileSync(
      path.join(logsDir, 'transcript_full.jsonl'),
      `${[
        'null',
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-22T15:10:00Z',
          content: 'Try editing config.ts',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-22T15:10:01Z',
          tool_calls: [{ name: 'edit_file', args: { Path: '"/tmp/config.ts"' } }],
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'ERROR',
          created_at: '2026-12-22T15:10:02Z',
          content: 'Encountered error in tool execution: target content not found',
        }),
      ].join('\n')}\n`,
      'utf8',
    );

    const sessions = await parseAgySessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].originalPath).toContain('transcript_full.jsonl');

    const ctx = await extractAgyContext(sessions[0]);
    expect(ctx.filesModified).toEqual([]);
  });
});
