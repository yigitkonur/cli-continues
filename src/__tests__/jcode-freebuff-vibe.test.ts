import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { extractAgenttyContext, parseAgenttySessions } from '../parsers/agentty.js';
import { extractFreebuffContext, parseFreebuffSessions } from '../parsers/freebuff.js';
import { extractJcodeContext, parseJcodeSessions } from '../parsers/jcode.js';
import { extractMistralVibeContext, parseMistralVibeSessions } from '../parsers/mistral-vibe.js';
import { createAgenttyFixture, createFreebuffFixture, createJcodeFixture } from './fixtures/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('JCode parser', () => {
  it('discovers sessions and extracts messages, tools, todos, plan, and memories', async () => {
    const fixture = createJcodeFixture();
    tempDirs.push(fixture.root);
    vi.stubEnv('JCODE_HOME', fixture.root);

    const sessions = await parseJcodeSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].source).toBe('jcode');
    expect(sessions[0].cwd).toBe('/home/user/project');
    expect(sessions[0].summary).toBe('Fix auth bug');
    expect(sessions[0].model).toBe('claude-sonnet-4');

    const ctx = await extractJcodeContext(sessions[0]);
    expect(ctx.recentMessages).toHaveLength(2);
    expect(ctx.recentMessages[0].content).toBe('Fix the authentication bug in login.ts');
    expect(ctx.filesModified).toContain('/home/user/project/src/login.ts');
    expect(ctx.pendingTasks).toContain('Add regression test for login.ts');
    expect(ctx.sessionNotes?.compactSummary).toContain('Auth Fix: Fix token validation in login.ts');
    expect(ctx.sessionNotes?.reasoning).toContain('[fact] Token validation requires checking expiry.');
  });
});

describe('Freebuff parser', () => {
  it('discovers chats from manicode projects and extracts blocks and tool calls', async () => {
    const fixture = createFreebuffFixture();
    tempDirs.push(fixture.root);
    vi.stubEnv('MANICODE_HOME', fixture.root);

    const sessions = await parseFreebuffSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].source).toBe('freebuff');
    expect(sessions[0].cwd).toBe('/home/user/project');
    expect(sessions[0].summary).toBe('Fix auth bug');

    const ctx = await extractFreebuffContext(sessions[0]);
    expect(ctx.recentMessages).toHaveLength(2);
    expect(ctx.recentMessages[0].content).toBe('Fix the authentication bug in login.ts');
    expect(ctx.recentMessages[1].content).toBe('I fixed the token check in login.ts.');
    expect(ctx.filesModified).toContain('src/login.ts');
  });
});

describe('Mistral Vibe unified session parser', () => {
  it('discovers and extracts unified journal sessions alongside legacy sessions', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-vibe-unified-'));
    tempDirs.push(root);
    const sessionDir = path.join(root, 'logs', 'session', 'unified', '0862321e-c962-c7df-4b67-0092a01c73c7');
    const journalDir = path.join(sessionDir, 'journal');
    fs.mkdirSync(journalDir, { recursive: true });

    fs.writeFileSync(
      path.join(sessionDir, 'meta.json'),
      JSON.stringify({
        session_id: '0862321e-c962-c7df-4b67-0092a01c73c7',
        start_time: '2026-12-11T05:08:27.715Z',
        end_time: '2026-12-11T11:55:04.965Z',
        environment: { working_directory: '/home/user/project' },
        title: 'Unified Vibe Session',
        config: { active_model: 'devstral-latest' },
      }),
    );

    fs.writeFileSync(
      path.join(sessionDir, 'listing-summary.json'),
      JSON.stringify({
        entry: {
          session: {
            id: '0862321e-c962-c7df-4b67-0092a01c73c7',
            title: 'Unified Vibe Session',
            preview: 'Inspect the proxy',
            createdAt: 1796965707715,
            updatedAt: 1796990342074,
          },
          metadata: { cwd: '/home/user/project', active_model: 'devstral-latest' },
        },
      }),
    );

    const journalLines = [
      JSON.stringify({
        type: 'projection_delta',
        payload: {
          delta: [
            {
              op: 'append_entry',
              entry: {
                type: 'message',
                role: 'user',
                content: [{ type: 'text', text: 'Inspect the proxy setup' }],
                createdAt: 1796965708000,
              },
            },
            {
              op: 'append_entry',
              entry: {
                type: 'reasoning',
                text: 'We should check the server config and verify all proxy endpoints.',
              },
            },
            {
              op: 'append_entry',
              entry: {
                type: 'effect',
                detail: {
                  kind: 'tool',
                  toolName: 'file_system.write_file',
                  input: { path: '/home/user/project/proxy.ts' },
                },
                state: { status: 'completed', outputText: 'written' },
              },
            },
            {
              op: 'append_entry',
              entry: {
                type: 'message',
                role: 'assistant',
                content: [{ type: 'text', text: 'I updated proxy.ts.' }],
                createdAt: 1796965710000,
              },
            },
          ],
        },
      }),
    ];
    fs.writeFileSync(path.join(journalDir, '0000000000000001.jsonl'), `${journalLines.join('\n')}\n`);

    vi.stubEnv('VIBE_HOME', root);
    const sessions = await parseMistralVibeSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].id).toBe('0862321e-c962-c7df-4b67-0092a01c73c7');
    expect(sessions[0].summary).toBe('Unified Vibe Session');

    const ctx = await extractMistralVibeContext(sessions[0]);
    expect(ctx.recentMessages).toHaveLength(2);
    expect(ctx.filesModified).toContain('/home/user/project/proxy.ts');
    expect(ctx.sessionNotes?.reasoning).toContain('We should check the server config and verify all proxy endpoints.');
  });
});

describe('Agentty parser', () => {
  it('discovers threads from AGENTTY_HOME and extracts messages, tool calls, and reasoning', async () => {
    const fixture = createAgenttyFixture();
    tempDirs.push(fixture.root);
    vi.stubEnv('AGENTTY_HOME', fixture.root);

    const sessions = await parseAgenttySessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].source).toBe('agentty');
    expect(sessions[0].cwd).toBe('/home/user/project');
    expect(sessions[0].summary).toBe('Fix auth bug');

    const ctx = await extractAgenttyContext(sessions[0]);
    expect(ctx.recentMessages).toHaveLength(2);
    expect(ctx.recentMessages[0].content).toBe('Fix the authentication bug in login.ts');
    expect(ctx.filesModified).toContain('src/login.ts');
    expect(ctx.sessionNotes?.reasoning).toContain(
      'Checked login.ts and verified that token expiry validation was missing.',
    );
  });

  it('reads native Xibe compactions records from <id>.meta.json', async () => {
    const fixture = createAgenttyFixture();
    tempDirs.push(fixture.root);
    vi.stubEnv('AGENTTY_HOME', fixture.root);

    const metaPath = path.join(fixture.root, 'threads', '0123456789abcdef.meta.json');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as Record<string, unknown>;
    meta.compactions = [
      { up_to_index: 4, summary: 'Earlier summary', created_at: 1700000000 },
      { up_to_index: 9, summary: 'Latest wire-only summary', created_at: 1700000100 },
    ];
    fs.writeFileSync(metaPath, JSON.stringify(meta));

    const sessions = await parseAgenttySessions();
    const ctx = await extractAgenttyContext(sessions[0]);
    expect(ctx.sessionNotes?.compactSummary).toBe('Latest wire-only summary');
  });
});
