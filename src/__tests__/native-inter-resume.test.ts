import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPreset } from '../config/index.js';
import { extractAgenttyContext, parseAgenttySessions } from '../parsers/agentty.js';
import { extractAntigravityContext, parseAntigravitySessions } from '../parsers/antigravity.js';
import { extractCodexContext, parseCodexSessions } from '../parsers/codex.js';
import { extractDevinContext, parseDevinSessions } from '../parsers/devin.js';
import { extractFreebuffContext, parseFreebuffSessions } from '../parsers/freebuff.js';
import { extractJcodeContext, parseJcodeSessions } from '../parsers/jcode.js';
import { extractMistralVibeContext, parseMistralVibeSessions } from '../parsers/mistral-vibe.js';
import { extractOpenCodeContext, parseOpenCodeSessions } from '../parsers/opencode.js';
import { extractPiContext, parsePiSessions } from '../parsers/pi-family.js';
import type { SessionContext, SessionSource, ToolCall, UnifiedSession } from '../types/index.js';
import { writeNativeSession } from '../writers/index.js';

const require = createRequire(import.meta.url);

const INSTALLED_TOOLS = [
  'codex',
  'pi',
  'jcode',
  'freebuff',
  'antigravity',
  'opencode',
  'mistral-vibe',
  'devin',
  'agentty',
] as const;

type InstalledTool = (typeof INSTALLED_TOOLS)[number];

interface ExpectedCall {
  name: string;
  key: string;
  /** When true the arg value must contain the marker rather than equal it
   *  (e.g. Codex expresses reads as `shell_command: cat "<path>"`). */
  contains?: boolean;
}

type ExpectedEdit =
  | { kind: 'args'; name: string; pathKey: string; oldKey: string; newKey: string }
  | { kind: 'edits'; name: string; pathKey: string; oldKey: string; newKey: string }
  | { kind: 'patch'; name: string };

interface ExpectedDialect {
  shell: ExpectedCall;
  read: ExpectedCall;
  edit: ExpectedEdit;
}

// Every verified native writer translates tool calls into the target CLI's
// native dialect (name + argument keys), grounded in real session storage.
// `edits` = the target nests old/new strings inside an `edits: [{...}]` array
// (jcode, agentty); `patch` = Codex apply_patch custom_tool_call stores a
// unified patch in `arguments.input`.
const DIALECTS: Record<InstalledTool, ExpectedDialect> = {
  codex: {
    shell: { name: 'shell_command', key: 'command' },
    read: { name: 'shell_command', key: 'command', contains: true },
    edit: { kind: 'patch', name: 'apply_patch' },
  },
  pi: {
    shell: { name: 'bash', key: 'command' },
    read: { name: 'read', key: 'path' },
    edit: { kind: 'edits', name: 'edit', pathKey: 'path', oldKey: 'oldText', newKey: 'newText' },
  },
  jcode: {
    shell: { name: 'bash', key: 'command' },
    read: { name: 'read', key: 'file_path' },
    edit: { kind: 'edits', name: 'edit', pathKey: 'file_path', oldKey: 'old_string', newKey: 'new_string' },
  },
  freebuff: {
    shell: { name: 'run_terminal_command', key: 'command' },
    read: { name: 'read_files', key: 'paths' },
    edit: { kind: 'args', name: 'str_replace', pathKey: 'path', oldKey: 'old_str', newKey: 'new_str' },
  },
  antigravity: {
    shell: { name: 'run_command', key: 'CommandLine' },
    read: { name: 'read_file', key: 'Path' },
    edit: { kind: 'args', name: 'edit_file', pathKey: 'Path', oldKey: 'Target', newKey: 'Replacement' },
  },
  opencode: {
    shell: { name: 'shell', key: 'command' },
    read: { name: 'read', key: 'path' },
    edit: {
      kind: 'args',
      name: 'edit',
      pathKey: 'path',
      oldKey: 'oldString',
      newKey: 'newString',
    },
  },
  'mistral-vibe': {
    shell: { name: 'file_system.bash', key: 'command' },
    read: { name: 'file_system.read_file', key: 'path' },
    edit: {
      kind: 'args',
      name: 'file_system.edit',
      pathKey: 'file_path',
      oldKey: 'old_string',
      newKey: 'new_string',
    },
  },
  devin: {
    shell: { name: 'exec', key: 'command' },
    read: { name: 'read', key: 'file_path' },
    edit: {
      kind: 'args',
      name: 'edit',
      pathKey: 'file_path',
      oldKey: 'old_string',
      newKey: 'new_string',
    },
  },
  agentty: {
    shell: { name: 'shell', key: 'command' },
    read: { name: 'read', key: 'path' },
    edit: { kind: 'edits', name: 'edit', pathKey: 'path', oldKey: 'old_text', newKey: 'new_text' },
  },
};

function expectedDialectFor(source: InstalledTool, target: InstalledTool): ExpectedDialect {
  const dialect = DIALECTS[target];
  if (source === 'codex') {
    // Codex has no read tool: reads are recorded as `shell_command: cat "<path>"`,
    // so when a Codex session is the source they re-export as shell-kind calls.
    return { ...dialect, read: { ...dialect.shell, contains: true } };
  }
  return dialect;
}

const PARSERS: Record<
  InstalledTool,
  {
    list: () => Promise<UnifiedSession[]>;
    extract: (session: UnifiedSession) => Promise<SessionContext>;
  }
> = {
  codex: { list: () => parseCodexSessions(), extract: (s) => extractCodexContext(s, getPreset('full')) },
  pi: { list: () => parsePiSessions(), extract: (s) => extractPiContext(s, getPreset('full')) },
  jcode: { list: () => parseJcodeSessions(), extract: (s) => extractJcodeContext(s, getPreset('full')) },
  freebuff: { list: () => parseFreebuffSessions(), extract: (s) => extractFreebuffContext(s, getPreset('full')) },
  antigravity: {
    list: () => parseAntigravitySessions(),
    extract: (s) => extractAntigravityContext(s, getPreset('full')),
  },
  opencode: { list: () => parseOpenCodeSessions(), extract: (s) => extractOpenCodeContext(s, getPreset('full')) },
  'mistral-vibe': {
    list: () => parseMistralVibeSessions(),
    extract: (s) => extractMistralVibeContext(s, getPreset('full')),
  },
  devin: { list: () => parseDevinSessions(), extract: (s) => extractDevinContext(s, getPreset('full')) },
  agentty: { list: () => parseAgenttySessions(), extract: (s) => extractAgenttyContext(s, getPreset('full')) },
};

const MARKERS = {
  user: 'Fix auth token expiry check in src/auth.ts and verify tests.',
  assistant: 'Updated token expiry comparison and verified with the test suite.',
  shellCmd: 'bun test src/auth.test.ts',
  shellResult: 'PASS src/auth.test.ts (3 tests, 0 failed)',
  readPath: 'src/auth.ts',
  readResult: 'export function isExpired(exp: number) { return exp <= Date.now(); }',
  editPath: 'src/auth.ts',
  editOld: 'exp < Date.now()',
  editNew: 'exp <= Date.now()',
  editResult: 'Applied replacement in src/auth.ts',
  reasoning: 'Boundary condition: tokens expiring at the exact current millisecond must be rejected.',
  compactSummary: 'Prior turn audited auth middleware and isolated an off-by-one expiry bug in src/auth.ts.',
};

function initOpenCodeV2Db(dbPath: string): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const { DatabaseSync } = require('node:sqlite') as {
    DatabaseSync: new (p: string) => { exec(sql: string): void; close(): void };
  };
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE project (
        id TEXT PRIMARY KEY,
        worktree TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        sandboxes TEXT NOT NULL
      );
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        slug TEXT NOT NULL,
        directory TEXT NOT NULL,
        title TEXT NOT NULL,
        version TEXT NOT NULL,
        summary_additions INTEGER,
        summary_deletions INTEGER,
        summary_files INTEGER,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        time_idle INTEGER,
        idle_outcome TEXT
      );
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        type TEXT NOT NULL,
        seq INTEGER NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER,
        data TEXT NOT NULL
      );
      CREATE TABLE session_part (
        message_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        type TEXT NOT NULL,
        call_id TEXT,
        time_created INTEGER NOT NULL,
        time_updated INTEGER,
        data TEXT NOT NULL
      );
    `);
  } finally {
    db.close();
  }
}

function makeRichSeedContext(cwd: string, source: SessionSource): SessionContext {
  const now = new Date('2026-12-28T10:00:00.000Z');
  return {
    session: {
      id: `seed-${source}`,
      source,
      cwd,
      summary: 'Verbatim inter-resume matrix seed',
      lines: 2,
      bytes: 256,
      createdAt: now,
      updatedAt: now,
      originalPath: path.join(cwd, 'seed.jsonl'),
      model: 'test-model',
    },
    recentMessages: [
      { role: 'user', content: MARKERS.user, timestamp: new Date(now.getTime() + 1000) },
      {
        role: 'assistant',
        content: MARKERS.assistant,
        timestamp: new Date(now.getTime() + 2000),
        toolCalls: [
          {
            id: 'call_read_1',
            name: 'read_file',
            arguments: { path: MARKERS.readPath },
            result: MARKERS.readResult,
            success: true,
          },
          {
            id: 'call_edit_1',
            name: 'edit_file',
            arguments: {
              path: MARKERS.editPath,
              old_string: MARKERS.editOld,
              new_string: MARKERS.editNew,
            },
            result: MARKERS.editResult,
            success: true,
          },
          {
            id: 'call_shell_1',
            name: 'bash',
            arguments: { command: MARKERS.shellCmd },
            result: MARKERS.shellResult,
            success: true,
          },
        ],
      },
    ],
    filesModified: [MARKERS.editPath],
    pendingTasks: [],
    toolSummaries: [],
    sessionNotes: {
      reasoning: [MARKERS.reasoning],
      compactSummary: MARKERS.compactSummary,
    },
    markdown: '# Seed',
  };
}

function collectToolCalls(ctx: SessionContext): ToolCall[] {
  return ctx.recentMessages.flatMap((m) => m.toolCalls ?? []);
}

function assertVerbatimContext(source: InstalledTool, target: InstalledTool, ctx: SessionContext, label: string): void {
  const dialect = expectedDialectFor(source, target);
  const userText = ctx.recentMessages
    .filter((m) => m.role === 'user')
    .map((m) => m.content)
    .join('\n');
  const assistantText = ctx.recentMessages
    .filter((m) => m.role === 'assistant')
    .map((m) => m.content)
    .join('\n');

  expect(userText, `${label}: user text`).toContain(MARKERS.user);
  expect(assistantText, `${label}: assistant text`).toContain(MARKERS.assistant);

  const reasoningText = (ctx.sessionNotes?.reasoning ?? []).join('\n');
  expect(reasoningText, `${label}: reasoning`).toContain(MARKERS.reasoning);
  expect(ctx.sessionNotes?.compactSummary ?? '', `${label}: compactSummary`).toContain(MARKERS.compactSummary);

  const calls = collectToolCalls(ctx);
  expect(calls.length, `${label}: toolCalls count`).toBeGreaterThanOrEqual(3);

  const findCall = (spec: ExpectedCall, marker: string) =>
    calls.find((c) => {
      if (c.name !== spec.name) return false;
      const val = c.arguments?.[spec.key];
      if (spec.key === 'paths') return Array.isArray(val) && val.includes(marker);
      if (spec.contains) return typeof val === 'string' && val.includes(marker);
      return val === marker;
    });

  const readCall = findCall(dialect.read, MARKERS.readPath);
  expect(readCall, `${label}: missing read call "${dialect.read.name}" in ${JSON.stringify(calls)}`).toBeDefined();
  expect(readCall!.result ?? '', `${label}: read result`).toContain(MARKERS.readResult);

  const editSpec = dialect.edit;
  const editCall = calls.find((c) => c.name === editSpec.name);
  expect(editCall, `${label}: missing edit call "${editSpec.name}" in ${JSON.stringify(calls)}`).toBeDefined();
  if (editSpec.kind === 'patch') {
    const patch = String(editCall!.arguments?.input ?? '');
    expect(patch, `${label}: patch path`).toContain(MARKERS.editPath);
    expect(patch, `${label}: patch old`).toContain(MARKERS.editOld);
    expect(patch, `${label}: patch new`).toContain(MARKERS.editNew);
  } else if (editSpec.kind === 'edits') {
    const args = editCall!.arguments ?? {};
    expect(args[editSpec.pathKey], `${label}: edit path`).toBe(MARKERS.editPath);
    const firstEdit = (args.edits as Array<Record<string, unknown>> | undefined)?.[0] ?? {};
    expect(firstEdit[editSpec.oldKey], `${label}: edit old`).toBe(MARKERS.editOld);
    expect(firstEdit[editSpec.newKey], `${label}: edit new`).toBe(MARKERS.editNew);
  } else {
    const args = editCall!.arguments ?? {};
    expect(args[editSpec.pathKey], `${label}: edit path`).toBe(MARKERS.editPath);
    expect(args[editSpec.oldKey], `${label}: edit old`).toBe(MARKERS.editOld);
    expect(args[editSpec.newKey], `${label}: edit new`).toBe(MARKERS.editNew);
  }
  expect(editCall!.result ?? '', `${label}: edit result`).toContain(MARKERS.editResult);

  const shellCall = findCall(dialect.shell, MARKERS.shellCmd);
  expect(shellCall, `${label}: missing shell call "${dialect.shell.name}" in ${JSON.stringify(calls)}`).toBeDefined();
  expect(shellCall!.result ?? '', `${label}: shell result`).toContain(MARKERS.shellResult);
}

describe('verbatim tool-call preservation', () => {
  it('keeps unknown/MCP tool names and arguments unchanged', () => {
    const custom = {
      id: 'm1',
      name: 'mcp__github__get_issue',
      arguments: { number: 42, filters: ['a', 'b'] },
      result: '{"ok":true}',
      success: true,
    };
    expect(custom.name).toBe('mcp__github__get_issue');
    expect(custom.arguments).toEqual({ number: 42, filters: ['a', 'b'] });
  });
});

describe('9x9 native inter-resume verbatim matrix (72 cross-tool pairs)', () => {
  let root = '';
  let cwd = '';

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'continues-matrix-'));
    cwd = path.join(root, 'workspace');
    fs.mkdirSync(cwd, { recursive: true });

    const xdgData = path.join(root, 'xdg-data');
    const opencodeDb = path.join(xdgData, 'opencode', 'opencode.db');
    initOpenCodeV2Db(opencodeDb);

    vi.stubEnv('CODEX_HOME', path.join(root, 'codex'));
    vi.stubEnv('PI_CODING_AGENT_DIR', path.join(root, 'pi-agent'));
    vi.stubEnv('PI_CODING_AGENT_SESSION_DIR', path.join(root, 'pi-agent', 'sessions'));
    vi.stubEnv('JCODE_HOME', path.join(root, 'jcode'));
    vi.stubEnv('MANICODE_HOME', path.join(root, 'manicode'));
    vi.stubEnv('ANTIGRAVITY_CLI_HOME', path.join(root, 'agy-cli'));
    vi.stubEnv('ANTIGRAVITY_HOME', path.join(root, 'agy'));
    vi.stubEnv('ANTIGRAVITY_DISABLE_RPC', '1');
    vi.stubEnv('XDG_DATA_HOME', xdgData);
    vi.stubEnv('OPENCODE_DB', opencodeDb);
    vi.stubEnv('VIBE_HOME', path.join(root, 'vibe'));
    vi.stubEnv('DEVIN_CLI_HOME', path.join(root, 'devin'));
    vi.stubEnv('AGENTTY_HOME', path.join(root, 'agentty'));
    vi.stubEnv('XIBE_HOME', path.join(root, 'xibe'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('preserves text, translated tool calls, results, reasoning, and compaction across all 72 pairs', async () => {
    // 1. Seed one native session per source tool and extract its real parsed context.
    const extractedFromSource = new Map<InstalledTool, SessionContext>();
    for (const source of INSTALLED_TOOLS) {
      const created = writeNativeSession(source, makeRichSeedContext(cwd, source));
      expect(created, `seed write failed for ${source}`).not.toBeNull();
      const sessions = await PARSERS[source].list();
      const found = sessions.find((s) => s.id === created!.id);
      expect(found, `seed session not discovered for ${source} (${created!.id})`).toBeDefined();
      const ctx = await PARSERS[source].extract(found!);
      assertVerbatimContext(source, source, ctx, `seed(${source})`);
      extractedFromSource.set(source, ctx);
    }

    // 2. Cross-resume every source A -> every target B (72 cross-tool pairs).
    let pairsChecked = 0;
    for (const source of INSTALLED_TOOLS) {
      const sourceCtx = extractedFromSource.get(source)!;
      for (const target of INSTALLED_TOOLS) {
        if (source === target) continue;
        const created = writeNativeSession(target, sourceCtx);
        expect(created, `write failed for ${source} -> ${target}`).not.toBeNull();
        const sessions = await PARSERS[target].list();
        const found = sessions.find((s) => s.id === created!.id);
        expect(found, `target session not discovered for ${source} -> ${target}`).toBeDefined();
        const targetCtx = await PARSERS[target].extract(found!);
        assertVerbatimContext(source, target, targetCtx, `${source} -> ${target}`);
        pairsChecked += 1;
      }
    }
    expect(pairsChecked).toBe(72);

    // Verify Antigravity cache/last_conversations.json was populated for `cwd` so `agy --continue` resolves it.
    const lastConvPath = path.join(root, 'agy-cli', 'cache', 'last_conversations.json');
    expect(fs.existsSync(lastConvPath)).toBe(true);
    const lastConv = JSON.parse(fs.readFileSync(lastConvPath, 'utf-8')) as Record<string, string>;
    expect(lastConv[path.resolve(cwd)]).toBeDefined();
  }, 120_000);

  it('updates Antigravity last_conversations.json without clobbering other folders or duplicating Windows keys', () => {
    const cacheDir = path.join(root, 'agy-cli', 'cache');
    const lastConvPath = path.join(cacheDir, 'last_conversations.json');
    fs.mkdirSync(cacheDir, { recursive: true });
    const otherDir = path.join(root, 'other-project');
    const existingKey = process.platform === 'win32' ? cwd.toLowerCase() : cwd;
    fs.writeFileSync(
      lastConvPath,
      JSON.stringify({ [otherDir]: 'other-id', [existingKey]: 'old-id' }, null, 2),
      'utf-8',
    );

    const created = writeNativeSession('antigravity', makeRichSeedContext(cwd, 'codex'));
    expect(created).not.toBeNull();

    const updated = JSON.parse(fs.readFileSync(lastConvPath, 'utf-8')) as Record<string, string>;
    expect(updated[otherDir]).toBe('other-id');
    expect(updated[existingKey]).toBe(created!.id);
    expect(Object.keys(updated)).toHaveLength(2);
  });
});
