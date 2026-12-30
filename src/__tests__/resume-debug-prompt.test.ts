import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionContext, UnifiedSession } from '../types/index.js';

const spawnMock = vi.fn();
const extractContextMock = vi.fn<() => Promise<SessionContext>>();
const saveContextMock = vi.fn();

vi.mock('node:child_process', () => ({
  spawn: spawnMock,
}));

vi.mock('../utils/index.js', () => ({
  extractContext: extractContextMock,
  saveContext: saveContextMock,
}));

const { crossToolResume } = await import('../utils/resume.js');

function makeSession(cwd: string): UnifiedSession {
  return {
    id: 'resume-debug-test',
    source: 'claude',
    cwd,
    repo: 'test/repo',
    branch: 'main',
    summary: 'Carry parser redesign context into codex',
    lines: 10,
    bytes: 100,
    createdAt: new Date('2026-04-15T00:00:00.000Z'),
    updatedAt: new Date('2026-04-15T00:00:00.000Z'),
    originalPath: path.join(cwd, 'session.jsonl'),
  };
}

function makeContext(session: UnifiedSession): SessionContext {
  return {
    session,
    recentMessages: [
      { role: 'user', content: 'Investigate parser drift.' },
      { role: 'assistant', content: 'I found several mismatches.' },
    ],
    filesModified: ['src/utils/markdown.ts'],
    pendingTasks: ['Implement pointer-first handoff'],
    toolSummaries: [],
    markdown: '# Session Handoff Context\n\nResearch-backed handoff body.',
  };
}

describe('crossToolResume debug prompt mode', () => {
  let cwd: string;
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'continues-debug-prompt-'));
    spawnMock.mockReset();
    extractContextMock.mockReset();
    saveContextMock.mockReset();
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {
      // Silence prompt output during tests.
    });
  });

  afterEach(() => {
    logSpy.mockRestore();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it('prints the inline handoff prompt and does not launch the target CLI', async () => {
    const session = makeSession(cwd);
    extractContextMock.mockResolvedValue(makeContext(session));

    await crossToolResume(session, 'codex', 'inline', undefined, { debugPrompt: true } as never);

    const output = logSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(output).toContain("I'm continuing a coding session from **Claude Code**");
    expect(output).toContain('# Session Handoff Context');
    expect(spawnMock).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(cwd, '.continues-handoff.md'))).toBe(true);
  });

  it('prints the reference handoff prompt and does not launch the target CLI', async () => {
    const session = makeSession(cwd);
    extractContextMock.mockResolvedValue(makeContext(session));

    await crossToolResume(session, 'codex', 'reference', undefined, { debugPrompt: true } as never);

    const output = logSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(output).toContain('# 🔄 Session Handoff');
    expect(output).toContain('.continues-handoff.md');
    expect(output).toContain('Read `.continues-handoff.md` first, then continue the work.');
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('uses a compact reference for large inline prompts and preserves the full handoff file', async () => {
    const session = makeSession(cwd);
    const markdown = '# Long handoff\n' + 'x'.repeat(140 * 1024);
    extractContextMock.mockResolvedValue({ ...makeContext(session), markdown });

    await crossToolResume(session, 'codex', 'inline', undefined, { debugPrompt: true });

    const output = logSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(output).toContain('Read `.continues-handoff.md` first');
    expect(Buffer.byteLength(output, 'utf8')).toBeLessThan(64 * 1024);
    expect(fs.readFileSync(path.join(cwd, '.continues-handoff.md'), 'utf8')).toBe(markdown);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('measures prompt size in UTF-8 bytes, not JS string length', async () => {
    const session = makeSession(cwd);
    const markdown = '界'.repeat(25 * 1024);
    extractContextMock.mockResolvedValue({ ...makeContext(session), markdown });

    await crossToolResume(session, 'codex', 'inline', undefined, { debugPrompt: true });

    const output = logSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(output).toContain('Read `.continues-handoff.md` first');
    expect(Buffer.byteLength(output, 'utf8')).toBeLessThan(64 * 1024);
    expect(fs.readFileSync(path.join(cwd, '.continues-handoff.md'), 'utf8')).toBe(markdown);
  });

  it('refuses to point to a handoff file that could not be written', async () => {
    const session = makeSession(cwd);
    const markdown = 'x'.repeat(140 * 1024);
    extractContextMock.mockResolvedValue({ ...makeContext(session), markdown });
    fs.mkdirSync(path.join(cwd, '.continues-handoff.md'));

    await expect(crossToolResume(session, 'codex', 'inline', undefined, { debugPrompt: true })).rejects.toThrow(
      'Failed to write handoff file',
    );
    expect(spawnMock).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('rejects invalid runtime targets before extracting context or writing handoff files', async () => {
    const session = makeSession(cwd);

    await expect(crossToolResume(session, 'not-a-tool' as never)).rejects.toThrow('Unknown source: "not-a-tool"');

    expect(extractContextMock).not.toHaveBeenCalled();
    expect(saveContextMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(cwd, '.continues-handoff.md'))).toBe(false);
  });
});
