import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const cli = fileURLToPath(new URL('../cli.ts', import.meta.url));
let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'continues-cli-'));
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

function run(...args: string[]) {
  const result = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), cli, ...args], {
    cwd: home,
    env: { HOME: home, USERPROFILE: home, PATH: home, ANTIGRAVITY_DISABLE_RPC: '1', NO_COLOR: '1' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15000,
  });
  expect(result.error).toBeUndefined();
  return result;
}

function writeSession(id: string) {
  const dir = path.join(home, '.codex', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const meta = { type: 'session_meta', payload: { id, cwd: home } };
  const message = { type: 'event_msg', payload: { type: 'user_message', message: 'Synthetic task' } };
  fs.writeFileSync(
    path.join(dir, `rollout-2026-01-15T10-00-00-${id}.jsonl`),
    `${JSON.stringify(meta)}\n${JSON.stringify(message)}\n`,
  );
}

describe('CLI discovery boundaries', () => {
  it.each([
    ['list --source typoo', 'source'],
    ['pick --source constructor', 'source'],
    ['list --limit 2trailing', 'limit'],
    ['dump all out --limit 1.5', 'limit'],
    ['inspect absent --truncate 0', 'truncate'],
    ['list --preset almost', 'preset'],
    ['list --config missing.yml', 'missing.yml'],
    ['codex 0', 'positive'],
  ])('rejects %s before touching storage', (command, hint) => {
    const result = run(...command.split(' '));
    expect(result.status).toBe(1);
    expect(result.stderr.toLowerCase()).toContain(hint);
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it('reads a source with no writable cache and keeps diagnostics off JSON stdout', () => {
    writeSession('one');
    fs.writeFileSync(path.join(home, '.continues'), 'unavailable');
    const result = run('list', '--source', 'codex', '--json', '--debug');
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject([{ id: 'one', source: 'codex' }]);
    expect(result.stderr).toContain('cache');
  });

  it('reports an unsuccessful explicit rebuild instead of claiming the cache was saved', () => {
    writeSession('one');
    fs.writeFileSync(path.join(home, '.continues'), 'unavailable');
    const result = run('rebuild');
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain('Index rebuilt');
    expect(result.stderr).toContain('cache');
  });

  it('shows help without opening an explicit config file', () => {
    const result = run('--config', 'missing.yml', '--help');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Usage: continues');
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it('does not export with a malformed explicit config', () => {
    writeSession('one');
    fs.writeFileSync(path.join(home, 'broken.yml'), 'preset: missing\n');
    const result = run('dump', 'all', 'out', '--config', 'broken.yml');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('broken.yml');
    expect(fs.existsSync(path.join(home, 'out'))).toBe(false);
  });

  it('honors explicit config and command-line preset overrides in inspect', () => {
    writeSession('one');
    fs.writeFileSync(path.join(home, 'config.yml'), 'preset: minimal\n');
    const result = run('inspect', 'one', '--config', 'config.yml');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('preset: minimal');
    expect(run('--preset', 'full', 'inspect', 'one', '--config', 'config.yml').stdout).toContain('preset: full');
  });

  it('rejects ambiguous and blank IDs without producing a handoff', () => {
    writeSession('dup-1');
    writeSession('dup-2');
    const result = run('inspect', 'dup', '--write-md', 'out.md');
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/ambiguous/i);
    expect(fs.existsSync(path.join(home, 'out.md'))).toBe(false);
    expect(run('inspect', '').status).toBe(1);
  });
});
