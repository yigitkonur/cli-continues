import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionSource, UnifiedSession } from '../types/index.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'continues-recovery-'));
const dir = path.join(home, '.continues');
const globalFile = path.join(dir, 'sessions.jsonl');
const sourceFile = path.join(dir, 'sessions.codex.jsonl');
const codex = vi.fn<() => Promise<UnifiedSession[]>>();
const claude = vi.fn<() => Promise<UnifiedSession[]>>();

vi.mock('../utils/parser-helpers.js', () => ({ homeDir: () => home }));
vi.mock('../parsers/registry.js', () => ({
  ALL_TOOLS: ['codex', 'claude'],
  adapters: {
    codex: { name: 'codex', parseSessions: codex },
    claude: { name: 'claude', parseSessions: claude },
  },
}));

const { buildIndex, buildSourceIndex, loadIndex, findSession, indexNeedsRebuild } = await import('../utils/index.js');

function session(id: string, source: SessionSource = 'codex', time = 1): UnifiedSession {
  return {
    id,
    source,
    cwd: home,
    createdAt: new Date(time),
    updatedAt: new Date(time),
    originalPath: path.join(home, id),
    lines: 1,
    bytes: 1,
  };
}

beforeEach(() => {
  codex.mockReset().mockResolvedValue([session('one')]);
  claude.mockReset().mockResolvedValue([]);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

describe('session index recovery', () => {
  it('returns healthy sources without publishing a partial scan or erasing the failed source', async () => {
    await buildIndex();
    codex.mockRejectedValueOnce(new Error('transient'));
    claude.mockResolvedValue([session('new', 'claude')]);
    expect(await buildIndex(true)).toEqual([session('new', 'claude')]);
    expect(loadIndex('codex')).toEqual([session('one')]);
    expect(await buildIndex()).toHaveLength(2);
    expect(codex).toHaveBeenCalledTimes(3);
  });

  it('distinguishes synchronous parser failures from empty sources and retries', async () => {
    claude.mockImplementationOnce(() => {
      throw new Error('busy');
    });
    expect(await buildIndex()).toEqual([session('one')]);
    expect(indexNeedsRebuild()).toBe(true);
    expect(await buildIndex()).toEqual([session('one')]);
    expect(indexNeedsRebuild()).toBe(false);
  });

  it('does not report an empty library when every adapter failed', async () => {
    claude.mockRejectedValue(new Error('failed'));
    codex.mockRejectedValue(new Error('failed'));
    await expect(buildIndex()).rejects.toThrow(/failed/i);
  });

  it('keeps healthy rows when an adapter returns a bad timestamp', async () => {
    codex.mockResolvedValue([session('invalid', 'codex', Number.NaN), session('good')]);
    expect(await buildIndex()).toEqual([session('good')]);
    expect(indexNeedsRebuild()).toBe(true);
  });

  it.each([
    '{',
    '{}',
    JSON.stringify({ ...session('bad'), updatedAt: 'broken' }),
  ])('reparses malformed cache rows %s', async (row) => {
    await buildIndex();
    fs.appendFileSync(globalFile, row + '\n');
    expect(indexNeedsRebuild()).toBe(true);
    expect(loadIndex()).toEqual([session('one')]);
    codex.mockResolvedValue([session('new')]);
    expect(await buildIndex()).toEqual([session('new')]);
  });

  it('does not turn a truncated cache into a successful empty scan', async () => {
    await buildSourceIndex('codex');
    fs.truncateSync(sourceFile, '#env:'.length + 64 + 1);
    expect(await buildSourceIndex('codex')).toEqual([session('one')]);
    expect(codex).toHaveBeenCalledTimes(2);
  });

  it('recovers a damaged source from the global index without another scan', async () => {
    await buildIndex();
    const originalTime = new Date(Date.now() - 4 * 60 * 1000);
    fs.utimesSync(globalFile, originalTime, originalTime);
    fs.appendFileSync(sourceFile, JSON.stringify(session('another', 'claude')) + '\n');
    expect(await buildSourceIndex('codex')).toEqual([session('one')]);
    expect(codex).toHaveBeenCalledTimes(1);
    expect(loadIndex('codex')).toEqual([session('one')]);
    expect(indexNeedsRebuild('codex')).toBe(false);
    expect(Math.abs(fs.statSync(sourceFile).mtimeMs - fs.statSync(globalFile).mtimeMs)).toBeLessThan(1);
  });

  it('does not publish a filtered parse or reuse unfiltered results for it', async () => {
    codex.mockResolvedValue([session('one'), session('two')]);
    await buildSourceIndex('codex');
    expect(await buildSourceIndex('codex', false, { limit: 1 })).toEqual([session('one')]);
    expect(await buildSourceIndex('codex', true, { cwd: '/other' })).toEqual([]);
    expect(loadIndex('codex')).toHaveLength(2);
  });

  it('does not trust a lightweight snapshot for exact counts', async () => {
    await buildSourceIndex('codex');
    codex.mockResolvedValue([{ ...session('one'), lines: 4 }]);
    expect((await buildSourceIndex('codex', false, { lightweight: false }))[0].lines).toBe(4);
  });

  it('invalidates the global index after a forced source refresh', async () => {
    await buildIndex();
    codex.mockResolvedValue([session('two')]);
    await buildSourceIndex('codex', true);
    expect(await buildIndex()).toEqual([session('two')]);
  });

  it('replaces snapshots atomically and keeps the old inode intact', async () => {
    await buildIndex();
    const previous = path.join(dir, 'previous');
    fs.linkSync(globalFile, previous);
    codex.mockResolvedValue([session('two')]);
    await buildIndex(true);
    expect(fs.readFileSync(previous, 'utf8')).toContain('"one"');
    expect(loadIndex()).toEqual([session('two')]);
    if (process.platform !== 'win32') expect(fs.statSync(globalFile).mode & 0o077).toBe(0);
  });

  it('still returns results and cleans up after a failed rename', async () => {
    fs.mkdirSync(sourceFile, { recursive: true });
    expect(await buildSourceIndex('codex')).toEqual([session('one')]);
    expect(fs.readdirSync(dir).filter((entry) => entry.endsWith('.tmp'))).toEqual([]);
    expect(await buildIndex()).toEqual([session('one')]);
    expect(loadIndex()).toEqual([session('one')]);
  });

  it('selects exact IDs before prefixes, rejects ambiguity and ignores empty queries', async () => {
    codex.mockResolvedValue([session('abc-long', 'codex', 2), session('abc')]);
    expect(await findSession('abc')).toEqual(session('abc'));
    expect(await findSession('abc-l')).toEqual(session('abc-long', 'codex', 2));
    await expect(findSession('ab')).rejects.toThrow(/ambiguous/i);
    expect(await findSession('')).toBeNull();
  });
});
