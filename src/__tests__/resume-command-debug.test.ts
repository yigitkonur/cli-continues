import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UnifiedSession } from '../types/index.js';

const findSessionMock = vi.fn<() => Promise<UnifiedSession | null>>();
const getAllSessionsMock = vi.fn();
const formatSessionMock = vi.fn(() => '[claude] test session');
const resumeMock = vi.fn();
const getResumeCommandMock = vi.fn(() => 'continues resume resume-debug-test --in codex');
const resolveCrossToolForwardingMock = vi.fn(() => ({
  mappedArgs: [],
  passthroughArgs: [],
  extraArgs: [],
  warnings: [],
  parsed: { tokens: [], occurrences: [] },
  consumedIndices: new Set<number>(),
}));
const selectTargetToolMock = vi.fn();

vi.mock('../utils/index.js', () => ({
  findSession: findSessionMock,
  getAllSessions: getAllSessionsMock,
  formatSession: formatSessionMock,
}));

vi.mock('../utils/resume.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../utils/resume.js')>();
  return {
    ...orig,
    resume: resumeMock,
    getResumeCommand: getResumeCommandMock,
    resolveCrossToolForwarding: resolveCrossToolForwardingMock,
  };
});

vi.mock('../commands/_shared.js', () => ({
  selectTargetTool: selectTargetToolMock,
  showForwardingWarnings: vi.fn(),
}));

const { resumeCommand } = await import('../commands/resume-cmd.js');

function makeSession(): UnifiedSession {
  return {
    id: 'resume-debug-test',
    source: 'claude',
    cwd: '/tmp/project',
    repo: 'test/repo',
    branch: 'main',
    summary: 'Test debug prompt passthrough',
    lines: 10,
    bytes: 100,
    createdAt: new Date('2026-04-15T00:00:00.000Z'),
    updatedAt: new Date('2026-04-15T00:00:00.000Z'),
    originalPath: '/tmp/project/session.jsonl',
  };
}

describe('resumeCommand debug prompt option', () => {
  const chdirSpy = vi.spyOn(process, 'chdir').mockImplementation(() => undefined);
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {
    // Silence command output during tests.
  });
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {
    // Silence error output during tests.
  });

  afterEach(() => {
    findSessionMock.mockReset();
    getAllSessionsMock.mockReset();
    resumeMock.mockReset();
    getResumeCommandMock.mockClear();
    resolveCrossToolForwardingMock.mockClear();
    selectTargetToolMock.mockReset();
    logSpy.mockClear();
    errorSpy.mockClear();
    chdirSpy.mockClear();
    process.exitCode = undefined;
  });

  it('forwards debugPrompt to resume and suppresses the normal session/command preamble', async () => {
    findSessionMock.mockResolvedValue(makeSession());

    await resumeCommand('resume-debug-test', { in: 'codex', noTui: true, debugPrompt: true } as never, {
      isTTY: false,
    });

    expect(resumeMock).toHaveBeenCalledTimes(1);
    expect(resumeMock.mock.calls[0]?.[4]).toMatchObject({ debugPrompt: true });

    const output = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(output).not.toContain('Session:');
    expect(output).not.toContain('Command:');
    expect(chdirSpy).toHaveBeenCalledWith('/tmp/project');
  });

  it('does not prompt when Commander maps --no-tui to tui false', async () => {
    findSessionMock.mockResolvedValue(makeSession());

    await resumeCommand('resume-debug-test', { tui: false } as never, { isTTY: true });

    expect(selectTargetToolMock).not.toHaveBeenCalled();
    expect(resumeMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'resume-debug-test' }),
      undefined,
      'inline',
      undefined,
      expect.any(Object),
    );
  });

  it('rejects invalid --in targets before resolving forwarding or resuming', async () => {
    findSessionMock.mockResolvedValue(makeSession());

    await resumeCommand('resume-debug-test', { in: 'not-a-tool', noTui: true } as never, {
      isTTY: false,
    });

    expect(process.exitCode).toBe(1);
    expect(resolveCrossToolForwardingMock).not.toHaveBeenCalled();
    expect(getResumeCommandMock).not.toHaveBeenCalled();
    expect(resumeMock).not.toHaveBeenCalled();
    expect(chdirSpy).not.toHaveBeenCalledWith('/tmp/project');
    expect(errorSpy.mock.calls.map((call) => call.join(' ')).join('\n')).toContain('Unknown target tool: not-a-tool');
  });
});
