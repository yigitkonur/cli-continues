import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseAgenttySessions } from '../parsers/agentty.js';
import { parseFreebuffSessions } from '../parsers/freebuff.js';
import { parseJcodeSessions } from '../parsers/jcode.js';
import type { SessionContext } from '../types/index.js';
import { getNativeWriterTools, writeNativeSession } from '../writers/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeContext(cwd: string): SessionContext {
  const now = new Date();
  return {
    session: {
      id: 'src-session-123',
      source: 'claude',
      cwd,
      summary: 'Native handoff test',
      lines: 2,
      bytes: 128,
      createdAt: now,
      updatedAt: now,
      originalPath: path.join(cwd, 'source.jsonl'),
      model: 'claude-sonnet-4',
    },
    recentMessages: [
      { role: 'user', content: 'Refactor the parser' },
      { role: 'assistant', content: 'Done refactoring.' },
    ],
    filesModified: [],
    pendingTasks: [],
    toolSummaries: [],
    markdown: '# Handoff',
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Native session writers', () => {
  it('registers all 22 native writers', () => {
    expect(getNativeWriterTools().sort()).toEqual([
      'agentty',
      'antigravity',
      'claude',
      'codex',
      'copilot',
      'cursor',
      'devin',
      'freebuff',
      'grok',
      'hermes',
      'jcode',
      'kilo-code',
      'kimi',
      'mastracode',
      'mistral-vibe',
      'muse',
      'omp',
      'opencode',
      'openhands',
      'pi',
      'qwen-code',
      'zcode',
    ]);
  });

  it('writes a JCode session matching real JCode schema (no display_role on user/assistant)', async () => {
    const home = makeTempDir('continues-native-jcode-');
    vi.stubEnv('JCODE_HOME', home);

    const created = writeNativeSession('jcode', makeContext('/home/user/project'));
    expect(created).not.toBeNull();
    const raw = JSON.parse(fs.readFileSync(created!.path, 'utf-8')) as {
      id: string;
      status: string;
      messages: Array<Record<string, unknown>>;
    };
    expect(raw.status).toBe('Closed');
    expect(raw.messages[0].display_role).toBeUndefined();
    expect(raw.messages[1].display_role).toBeUndefined();

    const sessions = await parseJcodeSessions();
    expect(sessions.some((s) => s.id === created!.id)).toBe(true);
  });

  it('writes an Agentty/Xibe thread with valid .ofs byte offsets and meta fields', async () => {
    const home = makeTempDir('continues-native-agentty-');
    vi.stubEnv('AGENTTY_HOME', home);

    const created = writeNativeSession('agentty', makeContext('/home/user/project'));
    expect(created).not.toBeNull();
    const ofsPath = created!.path.replace(/\.jsonl$/, '.ofs');
    const metaPath = created!.path.replace(/\.jsonl$/, '.meta.json');
    expect(fs.existsSync(ofsPath)).toBe(true);
    expect(fs.existsSync(metaPath)).toBe(true);

    const ofs = fs.readFileSync(ofsPath);
    expect(ofs.length).toBe(16);
    expect(ofs.readBigUInt64LE(0)).toBe(0n);
    const firstLine = fs.readFileSync(created!.path, 'utf-8').split('\n')[0];
    expect(ofs.readBigUInt64LE(8)).toBe(BigInt(Buffer.byteLength(`${firstLine}\n`, 'utf-8')));

    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as { message_count: number; auto_title_ok: boolean };
    expect(meta.message_count).toBe(2);
    expect(meta.auto_title_ok).toBe(true);

    const sessions = await parseAgenttySessions();
    expect(sessions.some((s) => s.id === created!.id)).toBe(true);
  });

  it('writes a Freebuff chat with both TUI blocks and mainAgentState.messageHistory', async () => {
    const home = makeTempDir('continues-native-freebuff-');
    vi.stubEnv('MANICODE_HOME', home);

    const created = writeNativeSession('freebuff', makeContext('/home/user/project'));
    expect(created).not.toBeNull();
    const msgs = JSON.parse(fs.readFileSync(path.join(created!.path, 'chat-messages.json'), 'utf-8')) as Array<{
      variant: string;
      blocks?: Array<{ type: string; content?: string; textType?: string }>;
    }>;
    expect(msgs[1].blocks?.[0]).toEqual({ type: 'text', content: 'Done refactoring.', textType: 'text' });

    const runState = JSON.parse(fs.readFileSync(path.join(created!.path, 'run-state.json'), 'utf-8')) as {
      sessionState: {
        fileContext: Record<string, unknown>;
        mainAgentState: { messageHistory: unknown[]; toolDefinitions: unknown };
      };
    };
    expect(runState.sessionState.mainAgentState.messageHistory).toHaveLength(2);
    expect(runState.sessionState.mainAgentState.toolDefinitions).toEqual({});
    expect(Array.isArray(runState.sessionState.mainAgentState.toolDefinitions)).toBe(false);
    for (const key of [
      'fileTokenScores',
      'tokenCallers',
      'knowledgeFiles',
      'userKnowledgeFiles',
      'agentTemplates',
      'customToolDefinitions',
      'skills',
      'gitChanges',
      'changesSinceLastChat',
      'shellConfigFiles',
      'systemInfo',
    ]) {
      expect(runState.sessionState.fileContext[key]).toEqual({});
    }

    const sessions = await parseFreebuffSessions();
    expect(sessions.some((s) => s.id === created!.id)).toBe(true);
  });

  it('writes Claude, Codex, Pi, OMP, Qwen, Mistral Vibe, Copilot, and Kimi native sessions', async () => {
    const claudeHome = makeTempDir('continues-native-claude-');
    vi.stubEnv('CLAUDE_CONFIG_DIR', claudeHome);
    const claudeRes = writeNativeSession('claude', makeContext(claudeHome));
    expect(fs.existsSync(claudeRes!.path)).toBe(true);
    vi.resetModules();
    const { parseClaudeSessions } = await import('../parsers/claude.js');
    expect((await parseClaudeSessions()).some((s) => s.id === claudeRes!.id)).toBe(true);

    const codexHome = makeTempDir('continues-native-codex-');
    vi.stubEnv('CODEX_HOME', codexHome);
    const codexRes = writeNativeSession('codex', makeContext(codexHome));
    expect(fs.existsSync(codexRes!.path)).toBe(true);
    vi.resetModules();
    const { parseCodexSessions } = await import('../parsers/codex.js');
    expect((await parseCodexSessions()).some((s) => s.id === codexRes!.id)).toBe(true);

    const piHome = makeTempDir('continues-native-pi-');
    vi.stubEnv('PI_CODING_AGENT_SESSION_DIR', piHome);
    const piRes = writeNativeSession('pi', makeContext(piHome));
    expect(fs.existsSync(piRes!.path)).toBe(true);
    vi.resetModules();
    const { parsePiSessions } = await import('../parsers/pi-family.js');
    expect((await parsePiSessions()).some((s) => s.id === piRes!.id)).toBe(true);

    const ompHome = makeTempDir('continues-native-omp-');
    const ompRes = writeNativeSession('omp', makeContext(ompHome));
    const firstLine = fs.readFileSync(ompRes!.path, 'utf-8').split('\n')[0];
    expect(Buffer.byteLength(`${firstLine}\n`, 'utf-8')).toBeGreaterThanOrEqual(256);
    expect(JSON.parse(firstLine).type).toBe('title');
    fs.rmSync(ompRes!.path, { force: true });

    const qwenHome = makeTempDir('continues-native-qwen-');
    vi.stubEnv('QWEN_RUNTIME_DIR', qwenHome);
    const qwenRes = writeNativeSession('qwen-code', makeContext(qwenHome));
    expect(fs.existsSync(qwenRes!.path)).toBe(true);
    vi.resetModules();
    const { parseQwenCodeSessions } = await import('../parsers/qwen-code.js');
    expect((await parseQwenCodeSessions()).some((s) => s.id === qwenRes!.id)).toBe(true);

    const vibeHome = makeTempDir('continues-native-vibe-');
    vi.stubEnv('VIBE_HOME', vibeHome);
    const vibeRes = writeNativeSession('mistral-vibe', makeContext(vibeHome));
    expect(fs.existsSync(path.join(vibeRes!.path, 'meta.json'))).toBe(true);
    expect(fs.existsSync(path.join(vibeRes!.path, 'CURRENT'))).toBe(true);
    expect(fs.existsSync(path.join(vibeRes!.path, 'listing-summary.json'))).toBe(true);
    vi.resetModules();
    const { extractMistralVibeContext, parseMistralVibeSessions } = await import('../parsers/mistral-vibe.js');
    const vibeSessions = await parseMistralVibeSessions();
    const vibeMatch = vibeSessions.find((s) => s.id === vibeRes!.id);
    expect(vibeMatch).toBeDefined();
    const vibeCtx = await extractMistralVibeContext(vibeMatch!);
    expect(vibeCtx.recentMessages.some((m) => m.content.includes('Refactor the parser'))).toBe(true);
    expect(vibeCtx.recentMessages.some((m) => m.content.includes('Done refactoring.'))).toBe(true);

    const copilotHome = makeTempDir('continues-native-copilot-');
    vi.stubEnv('COPILOT_HOME', copilotHome);
    const copilotRes = writeNativeSession('copilot', makeContext(copilotHome));
    expect(fs.existsSync(path.join(copilotRes!.path, 'workspace.yaml'))).toBe(true);
    vi.resetModules();
    const { parseCopilotSessions } = await import('../parsers/copilot.js');
    expect((await parseCopilotSessions()).some((s) => s.id === copilotRes!.id)).toBe(true);

    const kimiHome = makeTempDir('continues-native-kimi-');
    vi.stubEnv('KIMI_SHARE_DIR', kimiHome);
    const kimiRes = writeNativeSession('kimi', makeContext(kimiHome));
    expect(fs.existsSync(kimiRes!.path)).toBe(true);
  });

  it('writes Antigravity, OpenCode, Kilo Code, Cursor, and Devin native artifacts', async () => {
    const agyHome = makeTempDir('continues-native-agy-');
    vi.stubEnv('ANTIGRAVITY_CLI_HOME', agyHome);
    const agyRes = writeNativeSession('antigravity', makeContext(agyHome));
    expect(fs.existsSync(agyRes!.path)).toBe(true);
    vi.resetModules();
    const { extractAntigravityContext, parseAntigravitySessions } = await import('../parsers/antigravity.js');
    const agySessions = await parseAntigravitySessions();
    const agyMatch = agySessions.find((s) => s.id === agyRes!.id);
    expect(agyMatch).toBeDefined();
    const agyCtx = await extractAntigravityContext(agyMatch!);
    expect(agyCtx.recentMessages.some((m) => m.content.includes('Refactor the parser'))).toBe(true);
    expect(agyCtx.recentMessages.some((m) => m.content.includes('Done refactoring.'))).toBe(true);

    const xdgHome = makeTempDir('continues-native-xdg-');
    vi.stubEnv('XDG_DATA_HOME', xdgHome);
    const ocRes = writeNativeSession('opencode', makeContext(xdgHome));
    expect(fs.existsSync(ocRes!.path)).toBe(true);

    const kiloRes = writeNativeSession('kilo-code', makeContext(xdgHome));
    expect(fs.existsSync(kiloRes!.path)).toBe(true);
    const kiloBundle = JSON.parse(fs.readFileSync(kiloRes!.path, 'utf-8')) as {
      info: { id: string; version: string };
      messages: unknown[];
    };
    expect(kiloBundle.info.id).toBe(kiloRes!.id);
    expect(kiloBundle.messages).toHaveLength(2);

    const cursorHome = makeTempDir('continues-native-cursor-');
    vi.stubEnv('CURSOR_HOME', cursorHome);
    const cursorRes = writeNativeSession('cursor', makeContext(cursorHome));
    expect(fs.existsSync(cursorRes!.path)).toBe(true);

    const devinHome = makeTempDir('continues-native-devin-');
    vi.stubEnv('DEVIN_CLI_HOME', devinHome);
    const devinRes = writeNativeSession('devin', makeContext(devinHome));
    expect(fs.existsSync(devinRes!.path)).toBe(true);
  });

  it('writes and round-trips Grok, Hermes, MastraCode, Muse, OpenHands, and ZCode native sessions', async () => {
    const rich = makeContext('/home/user/project');
    rich.recentMessages[1].toolCalls = [
      { id: 'tc1', name: 'shell', arguments: { command: 'echo ok' }, result: 'ok', success: true },
    ];
    rich.sessionNotes = {
      reasoning: ['Checked target schema'],
      compactSummary: 'Prior summary marker',
    };

    const grokHome = makeTempDir('continues-native-grok-');
    vi.stubEnv('GROK_HOME', grokHome);
    const grokRes = writeNativeSession('grok', rich);
    expect(fs.existsSync(grokRes!.path)).toBe(true);
    vi.resetModules();
    const { parseGrokSessions, extractGrokContext } = await import('../parsers/grok.js');
    const grokMatch = (await parseGrokSessions()).find((s) => s.id === grokRes!.id);
    expect(grokMatch).toBeDefined();
    const grokCtx = await extractGrokContext(grokMatch!);
    expect(grokCtx.recentMessages.some((m) => m.content.includes('Refactor the parser'))).toBe(true);
    expect(grokCtx.sessionNotes?.compactSummary).toContain('Prior summary marker');

    const hermesHome = makeTempDir('continues-native-hermes-');
    vi.stubEnv('HERMES_HOME', hermesHome);
    const hermesRes = writeNativeSession('hermes', rich);
    expect(fs.existsSync(hermesRes!.path)).toBe(true);
    vi.resetModules();
    const { parseHermesSessions, extractHermesContext } = await import('../parsers/hermes.js');
    const hermesMatch = (await parseHermesSessions()).find((s) => s.id === hermesRes!.id);
    expect(hermesMatch).toBeDefined();
    const hermesCtx = await extractHermesContext(hermesMatch!);
    expect(hermesCtx.sessionNotes?.compactSummary).toContain('Prior summary marker');

    const mastraDir = makeTempDir('continues-native-mastra-');
    vi.stubEnv('MASTRA_APP_DATA_DIR', mastraDir);
    const mastraRes = writeNativeSession('mastracode', rich);
    expect(fs.existsSync(mastraRes!.path)).toBe(true);
    vi.resetModules();
    const { parseMastraCodeSessions, extractMastraCodeContext } = await import('../parsers/mastracode.js');
    const mastraMatch = (await parseMastraCodeSessions()).find((s) => s.id === mastraRes!.id);
    expect(mastraMatch).toBeDefined();
    const mastraCtx = await extractMastraCodeContext(mastraMatch!);
    expect(mastraCtx.sessionNotes?.reasoning?.join(' ')).toContain('Checked target schema');
    expect(mastraCtx.sessionNotes?.compactSummary).toContain('Prior summary marker');

    const xdgDir = makeTempDir('continues-native-muse-');
    vi.stubEnv('XDG_DATA_HOME', xdgDir);
    const museRes = writeNativeSession('muse', rich);
    expect(fs.existsSync(museRes!.path)).toBe(true);
    vi.resetModules();
    const { parseMuseSessions, extractMuseContext } = await import('../parsers/muse.js');
    const museMatch = (await parseMuseSessions()).find((s) => s.id === museRes!.id);
    expect(museMatch).toBeDefined();
    const museCtx = await extractMuseContext(museMatch!);
    expect(museCtx.recentMessages.some((m) => m.content.includes('Refactor the parser'))).toBe(true);

    const ohDir = makeTempDir('continues-native-openhands-');
    vi.stubEnv('OPENHANDS_CONVERSATIONS_DIR', ohDir);
    const ohRes = writeNativeSession('openhands', rich);
    expect(fs.existsSync(ohRes!.path)).toBe(true);
    vi.resetModules();
    const { parseOpenHandsSessions, extractOpenHandsContext } = await import('../parsers/openhands.js');
    const ohMatch = (await parseOpenHandsSessions()).find((s) => s.id === ohRes!.id);
    expect(ohMatch).toBeDefined();
    const ohCtx = await extractOpenHandsContext(ohMatch!);
    expect(ohCtx.sessionNotes?.compactSummary).toContain('Prior summary marker');

    const zcodeHome = makeTempDir('continues-native-zcode-');
    vi.stubEnv('ZCODE_HOME', zcodeHome);
    const zcodeRes = writeNativeSession('zcode', rich);
    expect(fs.existsSync(zcodeRes!.path)).toBe(true);
    vi.resetModules();
    const { parseZcodeSessions, extractZcodeContext } = await import('../parsers/zcode.js');
    const zcodeMatch = (await parseZcodeSessions()).find((s) => s.id === zcodeRes!.id);
    expect(zcodeMatch).toBeDefined();
    const zcodeCtx = await extractZcodeContext(zcodeMatch!);
    expect(zcodeCtx.sessionNotes?.compactSummary).toContain('Prior summary marker');
  });
});
