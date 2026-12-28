/**
 * Tests for shared utility modules created in Wave 2.
 * Covers: jsonl, fs-helpers, content, tool-extraction, parser-helpers additions.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getPreset } from '../config/index.js';
import { logger } from '../logger.js';
import type { ConversationMessage } from '../types/index.js';
import { classifyToolName } from '../types/tool-names.js';
import {
  cleanUserQueryText,
  extractRepoFromGitUrl,
  extractTextFromBlocks,
  isRealUserMessage,
  isSystemContent,
} from '../utils/content.js';
import { countDiffStats, extractStdoutTail, formatEditDiff, formatNewFileDiff } from '../utils/diff.js';
import { findFiles, listSubdirectories, mapConcurrent } from '../utils/fs-helpers.js';
import { getFileStats, readJsonlFile, scanJsonlFile, scanJsonlHead } from '../utils/jsonl.js';
import { generateHandoffMarkdown, safePath } from '../utils/markdown.js';
import { extractRepo, parseTokenBudget, trimMessages, trimMessagesToTokenBudget } from '../utils/parser-helpers.js';
import {
  type AnthropicMessage,
  extractAnthropicToolData,
  extractThinkingHighlights,
} from '../utils/tool-extraction.js';

// ── Temp file helpers ────────────────────────────────────────────────────────

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'continues-test-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  tmpDirs.length = 0;
});

// ── jsonl.ts ─────────────────────────────────────────────────────────────────

describe('readJsonlFile', () => {
  it('reads valid JSONL file', async () => {
    const dir = makeTmpDir();
    const file = path.join(dir, 'test.jsonl');
    fs.writeFileSync(file, '{"a":1}\n{"a":2}\n{"a":3}\n');

    const result = await readJsonlFile<{ a: number }>(file);
    expect(result).toHaveLength(3);
    expect(result[0].a).toBe(1);
    expect(result[2].a).toBe(3);
  });

  it('skips invalid lines', async () => {
    const dir = makeTmpDir();
    const file = path.join(dir, 'test.jsonl');
    fs.writeFileSync(file, '{"ok":true}\nnot json\n{"ok":false}\n');

    const result = await readJsonlFile<{ ok: boolean }>(file);
    expect(result).toHaveLength(2);
  });

  it('skips oversized lines without buffering them', async () => {
    const dir = makeTmpDir();
    const file = path.join(dir, 'test.jsonl');
    fs.writeFileSync(file, '{"ok":true}\n{"payload":"abcdefghijklmnopqrstuvwxyz"}\n{"ok":false}\n');

    const result = await readJsonlFile<{ ok: boolean }>(file, { maxLineChars: 12 });
    expect(result).toEqual([{ ok: true }, { ok: false }]);
  });

  it('returns empty array for non-existent file', async () => {
    const result = await readJsonlFile('/tmp/nonexistent-file.jsonl');
    expect(result).toEqual([]);
  });
});

describe('scanJsonlHead', () => {
  it('scans first N lines and stops', async () => {
    const dir = makeTmpDir();
    const file = path.join(dir, 'test.jsonl');
    const lines = Array.from({ length: 100 }, (_, i) => JSON.stringify({ i }));
    fs.writeFileSync(file, `${lines.join('\n')}\n`);

    const visited: number[] = [];
    await scanJsonlHead(file, 5, (parsed) => {
      visited.push((parsed as { i: number }).i);
      return 'continue';
    });

    expect(visited).toHaveLength(5);
    expect(visited).toEqual([0, 1, 2, 3, 4]);
  });

  it('supports early stop via visitor', async () => {
    const dir = makeTmpDir();
    const file = path.join(dir, 'test.jsonl');
    fs.writeFileSync(file, '{"type":"a"}\n{"type":"b"}\n{"type":"c"}\n');

    const visited: string[] = [];
    await scanJsonlHead(file, 100, (parsed) => {
      const p = parsed as { type: string };
      visited.push(p.type);
      return p.type === 'b' ? 'stop' : 'continue';
    });

    expect(visited).toEqual(['a', 'b']);
  });

  it('handles non-existent file gracefully', async () => {
    await scanJsonlHead('/tmp/nonexistent.jsonl', 10, () => 'continue');
    // No error thrown
  });

  it('keeps scanning after skipping an oversized line', async () => {
    const dir = makeTmpDir();
    const file = path.join(dir, 'test.jsonl');
    fs.writeFileSync(file, '{"i":0}\n{"payload":"abcdefghijklmnopqrstuvwxyz"}\n{"i":2}\n');

    const visited: number[] = [];
    await scanJsonlHead(
      file,
      5,
      (parsed) => {
        visited.push((parsed as { i: number }).i);
        return 'continue';
      },
      { maxLineChars: 10 },
    );

    expect(visited).toEqual([0, 2]);
  });

  it('stops at the configured byte limit without visiting partial lines', async () => {
    const dir = makeTmpDir();
    const file = path.join(dir, 'test.jsonl');
    fs.writeFileSync(file, '{"i":0}\n{"i":1}\n');

    const visited: number[] = [];
    await scanJsonlHead(
      file,
      5,
      (parsed) => {
        visited.push((parsed as { i: number }).i);
        return 'continue';
      },
      { maxBytes: 12 },
    );

    expect(visited).toEqual([0]);
  });
});

describe('scanJsonlFile', () => {
  it('streams every valid JSONL line', async () => {
    const dir = makeTmpDir();
    const file = path.join(dir, 'test.jsonl');
    const lines = Array.from({ length: 120 }, (_, i) => JSON.stringify({ i }));
    fs.writeFileSync(file, `${lines.join('\n')}\n`);

    const visited: number[] = [];
    await scanJsonlFile(file, (parsed) => {
      visited.push((parsed as { i: number }).i);
      return 'continue';
    });

    expect(visited.at(0)).toBe(0);
    expect(visited.at(-1)).toBe(119);
    expect(visited).toHaveLength(120);
  });

  it('supports early stop via visitor', async () => {
    const dir = makeTmpDir();
    const file = path.join(dir, 'test.jsonl');
    fs.writeFileSync(file, '{"type":"a"}\n{"type":"b"}\n{"type":"c"}\n');

    const visited: string[] = [];
    await scanJsonlFile(file, (parsed) => {
      const p = parsed as { type: string };
      visited.push(p.type);
      return p.type === 'b' ? 'stop' : 'continue';
    });

    expect(visited).toEqual(['a', 'b']);
  });

  it('skips malformed lines without logging parser error objects', async () => {
    const dir = makeTmpDir();
    const file = path.join(dir, 'test.jsonl');
    fs.writeFileSync(file, '{"i":1}\nnot-json\n{"i":2}\n');
    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {
      // keep test output quiet
    });

    const visited: number[] = [];
    await scanJsonlFile(file, (parsed) => {
      visited.push((parsed as { i: number }).i);
      return 'continue';
    });

    expect(visited).toEqual([1, 2]);
    expect(debugSpy).toHaveBeenCalledWith('jsonl: skipping invalid line at index', 1, 'in', file);
    expect(debugSpy.mock.calls[0]).toHaveLength(4);
    debugSpy.mockRestore();
  });
});

describe('getFileStats', () => {
  it('returns line count and byte size', async () => {
    const dir = makeTmpDir();
    const file = path.join(dir, 'test.jsonl');
    fs.writeFileSync(file, '{"a":1}\n{"a":2}\n{"a":3}\n');

    const stats = await getFileStats(file);
    expect(stats.lines).toBe(3);
    expect(stats.bytes).toBeGreaterThan(0);
  });

  it('counts a final unterminated line', async () => {
    const dir = makeTmpDir();
    const file = path.join(dir, 'test.jsonl');
    fs.writeFileSync(file, '{"a":1}\n{"a":2}');

    const stats = await getFileStats(file);
    expect(stats.lines).toBe(2);
  });
});

// ── fs-helpers.ts ────────────────────────────────────────────────────────────

describe('findFiles', () => {
  it('finds files matching predicate', () => {
    const dir = makeTmpDir();
    fs.writeFileSync(path.join(dir, 'a.jsonl'), '');
    fs.writeFileSync(path.join(dir, 'b.txt'), '');
    fs.writeFileSync(path.join(dir, 'c.jsonl'), '');

    const files = findFiles(dir, {
      match: (entry) => entry.name.endsWith('.jsonl'),
    });
    expect(files).toHaveLength(2);
  });

  it('recurses into subdirectories by default', () => {
    const dir = makeTmpDir();
    const sub = path.join(dir, 'sub');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(dir, 'a.jsonl'), '');
    fs.writeFileSync(path.join(sub, 'b.jsonl'), '');

    const files = findFiles(dir, {
      match: (entry) => entry.name.endsWith('.jsonl'),
    });
    expect(files).toHaveLength(2);
  });

  it('respects maxDepth', () => {
    const dir = makeTmpDir();
    const sub = path.join(dir, 'sub');
    const subsub = path.join(sub, 'subsub');
    fs.mkdirSync(sub);
    fs.mkdirSync(subsub);
    fs.writeFileSync(path.join(dir, 'a.jsonl'), '');
    fs.writeFileSync(path.join(sub, 'b.jsonl'), '');
    fs.writeFileSync(path.join(subsub, 'c.jsonl'), '');

    const files = findFiles(dir, {
      match: (entry) => entry.name.endsWith('.jsonl'),
      maxDepth: 1,
    });
    expect(files).toHaveLength(2); // a.jsonl + sub/b.jsonl
  });

  it('returns empty for non-existent directory', () => {
    const files = findFiles('/tmp/nonexistent-dir', {
      match: () => true,
    });
    expect(files).toEqual([]);
  });
});

describe('listSubdirectories', () => {
  it('lists immediate subdirectories', () => {
    const dir = makeTmpDir();
    fs.mkdirSync(path.join(dir, 'a'));
    fs.mkdirSync(path.join(dir, 'b'));
    fs.writeFileSync(path.join(dir, 'file.txt'), '');

    const dirs = listSubdirectories(dir);
    expect(dirs).toHaveLength(2);
  });

  it('returns empty for non-existent directory', () => {
    expect(listSubdirectories('/tmp/nonexistent-dir')).toEqual([]);
  });
});

describe('mapConcurrent', () => {
  it('preserves input order while mapping concurrently', async () => {
    const result = await mapConcurrent([3, 1, 2], 2, async (value, index) => {
      await new Promise((resolve) => setTimeout(resolve, (3 - index) * 2));
      return `${index}:${value}`;
    });

    expect(result).toEqual(['0:3', '1:1', '2:2']);
  });
});

// ── content.ts ───────────────────────────────────────────────────────────────

describe('extractTextFromBlocks', () => {
  it('returns string content as-is', () => {
    expect(extractTextFromBlocks('hello')).toBe('hello');
  });

  it('extracts text blocks from array', () => {
    const content = [
      { type: 'text', text: 'line 1' },
      { type: 'tool_use', text: 'not this' },
      { type: 'text', text: 'line 2' },
    ];
    expect(extractTextFromBlocks(content)).toBe('line 1\nline 2');
  });

  it('returns empty for undefined', () => {
    expect(extractTextFromBlocks(undefined)).toBe('');
  });
});

describe('isSystemContent', () => {
  it('detects system-reminder tags', () => {
    expect(isSystemContent('<system-reminder>...')).toBe(true);
  });

  it('detects permissions tags', () => {
    expect(isSystemContent('<permissions>...')).toBe(true);
  });

  it('does not flag regular text', () => {
    expect(isSystemContent('Hello, please fix the bug')).toBe(false);
  });
});

describe('isRealUserMessage', () => {
  it('accepts normal user text', () => {
    expect(isRealUserMessage('fix the login bug')).toBe(true);
  });

  it('rejects XML-prefixed content', () => {
    expect(isRealUserMessage('<environment_context>...')).toBe(false);
  });

  it('rejects commands', () => {
    expect(isRealUserMessage('/help')).toBe(false);
  });

  it('rejects handoff summaries', () => {
    expect(isRealUserMessage('Session Handoff from Claude')).toBe(false);
  });

  it('rejects empty text', () => {
    expect(isRealUserMessage('')).toBe(false);
  });
});

describe('extractRepoFromGitUrl', () => {
  it('extracts from HTTPS URL', () => {
    expect(extractRepoFromGitUrl('https://github.com/owner/repo.git')).toBe('owner/repo');
  });

  it('extracts from SSH URL', () => {
    expect(extractRepoFromGitUrl('git@github.com:owner/repo.git')).toBe('owner/repo');
  });

  it('extracts without .git suffix', () => {
    expect(extractRepoFromGitUrl('https://github.com/owner/repo')).toBe('owner/repo');
  });

  it('returns empty for invalid URL', () => {
    expect(extractRepoFromGitUrl('not-a-url')).toBe('');
  });

  it('returns empty for empty string', () => {
    expect(extractRepoFromGitUrl('')).toBe('');
  });
});

describe('cleanUserQueryText', () => {
  it('extracts text from user_query tags', () => {
    expect(cleanUserQueryText('<user_query>fix the bug</user_query>')).toBe('fix the bug');
  });

  it('returns original text if no tags', () => {
    expect(cleanUserQueryText('just text')).toBe('just text');
  });
});

// ── tool-extraction.ts ───────────────────────────────────────────────────────

describe('extractAnthropicToolData', () => {
  it('extracts shell tool usage', () => {
    const messages: AnthropicMessage[] = [
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'npm test' } }],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'exit code 0' }],
      },
    ];

    const { summaries } = extractAnthropicToolData(messages);
    expect(summaries).toHaveLength(1);
    expect(summaries[0].name).toBe('Bash');
    expect(summaries[0].count).toBe(1);
  });

  it('extracts file modifications', () => {
    const messages: AnthropicMessage[] = [
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tu1', name: 'Write', input: { file_path: '/tmp/test.ts' } },
          { type: 'tool_use', id: 'tu2', name: 'Edit', input: { file_path: '/tmp/other.ts' } },
        ],
      },
    ];

    const { filesModified } = extractAnthropicToolData(messages);
    expect(filesModified).toContain('/tmp/test.ts');
    expect(filesModified).toContain('/tmp/other.ts');
  });

  it('skips SKIP_TOOLS', () => {
    const messages: AnthropicMessage[] = [
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tu1', name: 'TodoWrite', input: {} },
          { type: 'tool_use', id: 'tu2', name: 'Read', input: { file_path: '/test.ts' } },
        ],
      },
    ];

    const { summaries } = extractAnthropicToolData(messages);
    expect(summaries).toHaveLength(1);
    expect(summaries[0].name).toBe('Read');
  });

  it('handles MCP tools', () => {
    const messages: AnthropicMessage[] = [
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu1', name: 'mcp__github-server___list-issues', input: { repo: 'test' } }],
      },
    ];

    const { summaries } = extractAnthropicToolData(messages);
    expect(summaries).toHaveLength(1);
    expect(summaries[0].name).toBe('mcp__github-server___list-issues');
  });

  it('tracks files modified by mcp__morph__edit_file', () => {
    const messages: AnthropicMessage[] = [
      {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'tu1',
            name: 'mcp__morph__edit_file',
            input: { path: '/tmp/edited-by-morph.ts', instruction: 'edit file', code_edit: '...' },
          },
        ],
      },
    ];

    const { filesModified } = extractAnthropicToolData(messages);
    expect(filesModified).toContain('/tmp/edited-by-morph.ts');
  });

  it('tracks files modified by morph___edit_file', () => {
    const messages: AnthropicMessage[] = [
      {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'tu1',
            name: 'morph___edit_file',
            input: { path: '/tmp/edited-by-morph-alias.ts', instruction: 'edit file', code_edit: '...' },
          },
        ],
      },
    ];

    const { filesModified, summaries } = extractAnthropicToolData(messages);
    expect(filesModified).toContain('/tmp/edited-by-morph-alias.ts');
    expect(summaries[0].samples[0].data).toMatchObject({
      category: 'edit',
      filePath: '/tmp/edited-by-morph-alias.ts',
    });
  });

  it('builds edit diff data from Droid old_str/new_str inputs', () => {
    const messages: AnthropicMessage[] = [
      {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'tu1',
            name: 'Edit',
            input: { path: '/tmp/droid-edit.ts', old_str: 'old value', new_str: 'new value' },
          },
        ],
      },
    ];

    const { filesModified, summaries } = extractAnthropicToolData(messages);
    expect(filesModified).toContain('/tmp/droid-edit.ts');
    expect(summaries[0].samples[0].data).toMatchObject({
      category: 'edit',
      filePath: '/tmp/droid-edit.ts',
      diffStats: { added: 1, removed: 1 },
    });
  });

  it('tracks ApplyPatch file paths from patch input text', () => {
    const patch = ['*** Begin Patch', '*** Update File: src/example.ts', '@@', '-old', '+new', '*** End Patch'].join(
      '\n',
    );
    const messages: AnthropicMessage[] = [
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu1', name: 'ApplyPatch', input: { input: patch } }],
      },
    ];

    const { filesModified, summaries } = extractAnthropicToolData(messages);
    expect(filesModified).toContain('src/example.ts');
    expect(summaries[0].samples[0].data).toMatchObject({
      category: 'edit',
      filePath: 'src/example.ts',
    });
  });

  it('strips tab timestamp suffixes from unified diff file paths', () => {
    const patch = [
      '--- a/src/example.ts\t2026-04-27 10:00:00',
      '+++ b/src/example.ts\t2026-04-27 10:01:00',
      '@@',
      '-old',
      '+new',
    ].join('\n');
    const messages: AnthropicMessage[] = [
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu1', name: 'ApplyPatch', input: { patch } }],
      },
    ];

    const { filesModified, summaries } = extractAnthropicToolData(messages);

    expect(filesModified).toContain('src/example.ts');
    expect(filesModified.some((filePath) => filePath.includes('\t'))).toBe(false);
    expect(summaries[0].samples[0].data).toMatchObject({
      category: 'edit',
      filePath: 'src/example.ts',
    });
  });

  it('caps stored patch diffs at the edit max chars limit', () => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: src/big.ts',
      '@@',
      ...Array.from({ length: 40 }, (_, index) => `+line ${index}`),
      '*** End Patch',
    ].join('\n');
    const config = {
      ...getPreset('minimal'),
      edit: { ...getPreset('minimal').edit, maxChars: 80 },
    };
    const messages: AnthropicMessage[] = [
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu1', name: 'ApplyPatch', input: { input: patch } }],
      },
    ];

    const { summaries } = extractAnthropicToolData(messages, config);
    const sample = summaries[0].samples[0].data;

    expect(sample).toMatchObject({ category: 'edit', filePath: 'src/big.ts' });
    if (sample?.category === 'edit') {
      expect(sample.diff?.length).toBeLessThanOrEqual(80);
      expect(sample.diff).toContain('...');
    }
  });

  it('handles empty messages', () => {
    const { summaries, filesModified } = extractAnthropicToolData([]);
    expect(summaries).toEqual([]);
    expect(filesModified).toEqual([]);
  });
});

describe('extractThinkingHighlights', () => {
  it('extracts reasoning from thinking blocks', () => {
    const messages: AnthropicMessage[] = [
      {
        role: 'assistant',
        content: [{ type: 'thinking', thinking: 'I need to understand the authentication flow before making changes' }],
      },
    ];

    const highlights = extractThinkingHighlights(messages);
    expect(highlights).toHaveLength(1);
    expect(highlights[0]).toContain('I need to understand the authentication flow');
  });

  it('respects maxHighlights limit', () => {
    const messages: AnthropicMessage[] = Array.from({ length: 10 }, () => ({
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'Some reasoning that is long enough to be captured here' }],
    }));

    const highlights = extractThinkingHighlights(messages, 3);
    expect(highlights).toHaveLength(3);
  });

  it('skips very short thinking blocks', () => {
    const messages: AnthropicMessage[] = [
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'ok' }, // too short
          { type: 'thinking', thinking: 'This is a substantial reasoning block that should be captured' },
        ],
      },
    ];

    const highlights = extractThinkingHighlights(messages);
    expect(highlights).toHaveLength(1);
  });

  it('uses text field as fallback when thinking is absent', () => {
    const messages: AnthropicMessage[] = [
      {
        role: 'assistant',
        content: [{ type: 'thinking', text: 'Reasoning via text field which is quite long enough' }],
      },
    ];

    const highlights = extractThinkingHighlights(messages);
    expect(highlights).toHaveLength(1);
  });
});

// ── parser-helpers.ts additions ──────────────────────────────────────────────

describe('extractRepo', () => {
  it('prefers git URL when available', () => {
    expect(
      extractRepo({
        gitUrl: 'https://github.com/owner/repo.git',
        cwd: '/home/user/project',
      }),
    ).toBe('owner/repo');
  });

  it('falls back to cwd when no git URL', () => {
    expect(extractRepo({ cwd: '/home/user/project' })).toBe('user/project');
  });

  it('falls back to cwd when git URL is invalid', () => {
    expect(
      extractRepo({
        gitUrl: 'not-a-url',
        cwd: '/home/user/project',
      }),
    ).toBe('user/project');
  });

  it('returns empty for no inputs', () => {
    expect(extractRepo({})).toBe('');
  });
});

describe('trimMessages', () => {
  const msg = (role: 'user' | 'assistant', i: number): ConversationMessage => ({
    role,
    content: `msg ${i}`,
  });

  it('returns last N messages', () => {
    const msgs = [msg('user', 1), msg('assistant', 2), msg('user', 3), msg('assistant', 4)];
    expect(trimMessages(msgs, 2)).toHaveLength(2);
    expect(trimMessages(msgs, 2)[0].content).toBe('msg 3');
  });

  it('includes last user message when tail has none', () => {
    const msgs = [msg('user', 1), msg('assistant', 2), msg('assistant', 3), msg('assistant', 4), msg('assistant', 5)];
    const trimmed = trimMessages(msgs, 3);
    expect(trimmed.some((m) => m.role === 'user')).toBe(true);
  });

  it('returns all messages when count <= maxCount', () => {
    const msgs = [msg('user', 1), msg('assistant', 2)];
    expect(trimMessages(msgs, 10)).toHaveLength(2);
  });

  it('returns all messages when maxCount is 0 (unlimited)', () => {
    const msgs = [msg('user', 1), msg('assistant', 2), msg('user', 3)];
    expect(trimMessages(msgs, 0)).toHaveLength(3);
  });
});

describe('trimMessagesToTokenBudget', () => {
  const msg = (role: 'user' | 'assistant', content: string): ConversationMessage => ({ role, content });

  it('returns all messages when maxTokens <= 0', () => {
    const msgs = [msg('user', 'a'.repeat(100)), msg('assistant', 'b'.repeat(100))];
    const res = trimMessagesToTokenBudget(msgs, 0);
    expect(res.messages).toHaveLength(2);
    expect(res.droppedCount).toBe(0);
  });

  it('drops oldest messages to fit within token budget', () => {
    // Each message is 40 chars = 10 tokens
    const msgs = [msg('user', 'a'.repeat(40)), msg('assistant', 'b'.repeat(40)), msg('user', 'c'.repeat(40))];
    const res = trimMessagesToTokenBudget(msgs, 20);
    expect(res.messages).toHaveLength(2);
    expect(res.droppedCount).toBe(1);
    expect(res.messages[0].content).toBe('b'.repeat(40));
  });

  it('always keeps at least the newest message', () => {
    const msgs = [msg('user', 'a'.repeat(100)), msg('assistant', 'b'.repeat(400))];
    const res = trimMessagesToTokenBudget(msgs, 10);
    expect(res.messages).toHaveLength(1);
    expect(res.droppedCount).toBe(1);
    expect(res.messages[0].content).toBe('b'.repeat(400));
  });
});

describe('parseTokenBudget', () => {
  it('parses plain integers and separators', () => {
    expect(parseTokenBudget('80000')).toBe(80_000);
    expect(parseTokenBudget('80,000')).toBe(80_000);
    expect(parseTokenBudget('120_000')).toBe(120_000);
    expect(parseTokenBudget(' 5000 ')).toBe(5_000);
  });

  it('parses k, m, and b suffixes (case-insensitive, decimals)', () => {
    expect(parseTokenBudget('80k')).toBe(80_000);
    expect(parseTokenBudget('80K')).toBe(80_000);
    expect(parseTokenBudget('1M')).toBe(1_000_000);
    expect(parseTokenBudget('1.5m')).toBe(1_500_000);
    expect(parseTokenBudget('12.5k')).toBe(12_500);
    expect(parseTokenBudget('1b')).toBe(1_000_000_000);
  });

  it('rejects invalid or non-positive values', () => {
    expect(parseTokenBudget('0')).toBeNull();
    expect(parseTokenBudget('0k')).toBeNull();
    expect(parseTokenBudget('-10k')).toBeNull();
    expect(parseTokenBudget('abc')).toBeNull();
    expect(parseTokenBudget('')).toBeNull();
    expect(parseTokenBudget('10x')).toBeNull();
  });
});

// ── classifyToolName ────────────────────────────────────────────────────────

describe('classifyToolName', () => {
  it('classifies shell tools', () => {
    expect(classifyToolName('Bash')).toBe('shell');
    expect(classifyToolName('bash')).toBe('shell');
    expect(classifyToolName('exec_command')).toBe('shell');
    expect(classifyToolName('run_terminal_command')).toBe('shell');
  });

  it('classifies file operation tools', () => {
    expect(classifyToolName('Read')).toBe('read');
    expect(classifyToolName('Write')).toBe('write');
    expect(classifyToolName('Edit')).toBe('edit');
    expect(classifyToolName('apply_diff')).toBe('edit');
    expect(classifyToolName('create')).toBe('write');
    expect(classifyToolName('create_file')).toBe('write');
  });

  it('classifies search tools', () => {
    expect(classifyToolName('Grep')).toBe('grep');
    expect(classifyToolName('Glob')).toBe('glob');
    expect(classifyToolName('WebSearch')).toBe('search');
    expect(classifyToolName('WebFetch')).toBe('fetch');
  });

  it('classifies task and ask tools', () => {
    expect(classifyToolName('Task')).toBe('task');
    expect(classifyToolName('TaskOutput')).toBe('task');
    expect(classifyToolName('AskUserQuestion')).toBe('ask');
  });

  it('returns undefined for skip tools', () => {
    expect(classifyToolName('TodoWrite')).toBeUndefined();
  });

  it('returns mcp for unknown tools', () => {
    expect(classifyToolName('ExitPlanMode')).toBe('mcp');
    expect(classifyToolName('mcp__github__list_issues')).toBe('mcp');
    expect(classifyToolName('some-custom-tool')).toBe('mcp');
    expect(classifyToolName('unknown_tool')).toBe('mcp');
  });
});

// ── diff utilities ──────────────────────────────────────────────────────────

describe('formatNewFileDiff', () => {
  it('formats new file as all + lines', () => {
    const content = 'line1\nline2\nline3';
    const { diff, truncated } = formatNewFileDiff(content, 'test.ts', 200);
    expect(diff).toContain('+++ b/test.ts');
    expect(diff).toContain('+line1');
    expect(diff).toContain('+line2');
    expect(diff).toContain('+line3');
    expect(truncated).toBe(0);
  });

  it('truncates when exceeding maxLines', () => {
    const lines = Array.from({ length: 250 }, (_, i) => `line${i}`);
    const { diff, truncated } = formatNewFileDiff(lines.join('\n'), 'big.ts', 200);
    expect(truncated).toBe(50);
    expect(diff).toContain('+50 lines truncated');
  });
});

describe('formatEditDiff', () => {
  it('formats old/new as - and + lines', () => {
    const { diff } = formatEditDiff('old line', 'new line', 'file.ts', 200);
    expect(diff).toContain('-old line');
    expect(diff).toContain('+new line');
    expect(diff).toContain('--- a/file.ts');
    expect(diff).toContain('+++ b/file.ts');
  });
});

describe('extractStdoutTail', () => {
  it('returns last N non-empty lines', () => {
    const output = 'line1\nline2\nline3\nline4\nline5\nline6\nline7';
    expect(extractStdoutTail(output, 3)).toBe('line5\nline6\nline7');
  });

  it('skips empty lines', () => {
    const output = 'line1\n\n\nline2\n\nline3\n\n';
    expect(extractStdoutTail(output, 2)).toBe('line2\nline3');
  });
});

describe('countDiffStats', () => {
  it('counts added and removed lines', () => {
    const diff = '--- a/f.ts\n+++ b/f.ts\n-old\n+new1\n+new2\n context';
    const stats = countDiffStats(diff);
    expect(stats.added).toBe(2);
    expect(stats.removed).toBe(1);
  });
});

// ── Structured tool data in extractAnthropicToolData ────────────────────────

describe('extractAnthropicToolData structured data', () => {
  it('produces ShellSampleData with exitCode and stdoutTail', () => {
    const messages: AnthropicMessage[] = [
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'npm test' } }],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'Tests passed\nexit code 0' }],
      },
    ];

    const { summaries } = extractAnthropicToolData(messages);
    const shell = summaries.find((s) => s.name === 'Bash');
    expect(shell).toBeDefined();
    const sample = shell!.samples[0];
    expect(sample.data).toBeDefined();
    expect(sample.data!.category).toBe('shell');
    if (sample.data!.category === 'shell') {
      expect(sample.data!.command).toBe('npm test');
      expect(sample.data!.exitCode).toBe(0);
    }
  });

  it('produces ReadSampleData with filePath', () => {
    const messages: AnthropicMessage[] = [
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: '/src/app.ts', offset: 10, limit: 50 } },
        ],
      },
    ];

    const { summaries } = extractAnthropicToolData(messages);
    const read = summaries.find((s) => s.name === 'Read');
    expect(read).toBeDefined();
    const sample = read!.samples[0];
    expect(sample.data).toBeDefined();
    if (sample.data!.category === 'read') {
      expect(sample.data!.filePath).toBe('/src/app.ts');
      expect(sample.data!.lineStart).toBe(10);
    }
  });

  it('produces WriteSampleData with diff for new files', () => {
    const messages: AnthropicMessage[] = [
      {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'tu1',
            name: 'create_file',
            input: { file_path: '/src/new.ts', content: 'export const foo = 1;\nexport const bar = 2;' },
          },
        ],
      },
    ];

    const { summaries } = extractAnthropicToolData(messages);
    const write = summaries.find((s) => s.name === 'create_file');
    expect(write).toBeDefined();
    const sample = write!.samples[0];
    expect(sample.data).toBeDefined();
    if (sample.data!.category === 'write') {
      expect(sample.data!.filePath).toBe('/src/new.ts');
      expect(sample.data!.isNewFile).toBe(true);
      expect(sample.data!.diff).toContain('+export const foo = 1;');
      expect(sample.data!.diffStats).toBeDefined();
      expect(sample.data!.diffStats!.added).toBe(2);
    }
  });

  it('produces EditSampleData with diff', () => {
    const messages: AnthropicMessage[] = [
      {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'tu1',
            name: 'Edit',
            input: { file_path: '/src/app.ts', old_string: 'const x = 1;', new_string: 'const x = 2;\nconst y = 3;' },
          },
        ],
      },
    ];

    const { summaries } = extractAnthropicToolData(messages);
    const edit = summaries.find((s) => s.name === 'Edit');
    expect(edit).toBeDefined();
    const sample = edit!.samples[0];
    expect(sample.data).toBeDefined();
    if (sample.data!.category === 'edit') {
      expect(sample.data!.filePath).toBe('/src/app.ts');
      expect(sample.data!.diff).toContain('-const x = 1;');
      expect(sample.data!.diff).toContain('+const x = 2;');
      expect(sample.data!.diffStats!.added).toBe(2);
      expect(sample.data!.diffStats!.removed).toBe(1);
    }
  });

  it('produces GrepSampleData with pattern', () => {
    const messages: AnthropicMessage[] = [
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu1', name: 'Grep', input: { pattern: 'TODO', path: 'src/' } }],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu1', content: 'Found 3 matches\nsrc/a.ts\nsrc/b.ts\nsrc/c.ts' },
        ],
      },
    ];

    const { summaries } = extractAnthropicToolData(messages);
    const grep = summaries.find((s) => s.name === 'Grep');
    expect(grep).toBeDefined();
    if (grep!.samples[0].data!.category === 'grep') {
      expect(grep!.samples[0].data!.pattern).toBe('TODO');
      expect(grep!.samples[0].data!.targetPath).toBe('src/');
      expect(grep!.samples[0].data!.matchCount).toBe(3);
    }
  });

  it('tracks errors for shell commands with non-zero exit', () => {
    const messages: AnthropicMessage[] = [
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'npm test' } }],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'FAIL\nexit code 1' }],
      },
    ];

    const { summaries } = extractAnthropicToolData(messages);
    const shell = summaries.find((s) => s.name === 'Bash');
    expect(shell!.errorCount).toBe(1);
    if (shell!.samples[0].data!.category === 'shell') {
      expect(shell!.samples[0].data!.errored).toBe(true);
      expect(shell!.samples[0].data!.exitCode).toBe(1);
    }
  });

  it('produces McpSampleData for MCP tools', () => {
    const messages: AnthropicMessage[] = [
      {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'tu1',
            name: 'mcp__github__list_issues',
            input: { repo: 'test/repo', state: 'open' },
          },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu1', content: '[{"number": 42, "title": "Bug"}]' }],
      },
    ];

    const { summaries } = extractAnthropicToolData(messages);
    const mcp = summaries.find((s) => s.name === 'mcp__github__list_issues');
    expect(mcp).toBeDefined();
    if (mcp!.samples[0].data!.category === 'mcp') {
      expect(mcp!.samples[0].data!.toolName).toBe('mcp__github__list_issues');
      expect(mcp!.samples[0].data!.params).toContain('repo=');
      expect(mcp!.samples[0].data!.result).toBeDefined();
    }
  });

  it('captures errorMessage for failed shell commands', () => {
    const messages: AnthropicMessage[] = [
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'rm -rf /nope' } }],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu1', content: 'Permission denied\nexit code 1', is_error: true },
        ],
      },
    ];
    const { summaries } = extractAnthropicToolData(messages);
    const shell = summaries.find((s) => s.name === 'Bash');
    expect(shell).toBeDefined();
    if (shell!.samples[0].data!.category === 'shell') {
      expect(shell!.samples[0].data!.errored).toBe(true);
      expect(shell!.samples[0].data!.errorMessage).toContain('Permission denied');
    }
  });

  it('derives isNewFile=true for Create tool, undefined for Write tool', () => {
    const messages: AnthropicMessage[] = [
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tu1', name: 'Create', input: { file_path: '/a.ts', content: 'x' } },
          { type: 'tool_use', id: 'tu2', name: 'Write', input: { file_path: '/b.ts', content: 'y' } },
        ],
      },
    ];
    const { summaries } = extractAnthropicToolData(messages);
    const create = summaries.find((s) => s.name === 'Create');
    const write = summaries.find((s) => s.name === 'Write');
    expect(create).toBeDefined();
    expect(write).toBeDefined();
    if (create!.samples[0].data!.category === 'write') {
      expect(create!.samples[0].data!.isNewFile).toBe(true);
    }
    if (write!.samples[0].data!.category === 'write') {
      expect(write!.samples[0].data!.isNewFile).toBeUndefined();
    }
  });

  it('captures SearchSampleData with result preview', () => {
    const messages: AnthropicMessage[] = [
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu1', name: 'WebSearch', input: { query: 'vitest mocking' } }],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'Found 5 results\n1. vitest docs...' }],
      },
    ];
    const { summaries } = extractAnthropicToolData(messages);
    const search = summaries.find((s) => s.name === 'WebSearch');
    expect(search).toBeDefined();
    if (search!.samples[0].data!.category === 'search') {
      expect(search!.samples[0].data!.query).toBe('vitest mocking');
      expect(search!.samples[0].data!.resultPreview).toContain('Found 5 results');
      expect(search!.samples[0].data!.resultCount).toBe(5);
    }
  });
});

// ── Tool name classification v2 (new aliases) ──────────────────────────────

describe('classifyToolName v2 aliases', () => {
  it('classifies apply_patch as edit', () => {
    expect(classifyToolName('apply_patch')).toBe('edit');
  });

  it('classifies web_search_call as search', () => {
    expect(classifyToolName('web_search_call')).toBe('search');
  });

  it('skips update_plan and view_image', () => {
    expect(classifyToolName('update_plan')).toBeUndefined();
    expect(classifyToolName('view_image')).toBeUndefined();
  });
});

// ── v4.1.0 — detectCategory fallback uses classifyToolName ──────────────────

describe('detectCategory fallback via classifyToolName', () => {
  // We test indirectly via generateHandoffMarkdown — if a tool summary has
  // no structured data, the fallback should still classify it correctly.
  // The key guarantee: classifyToolName covers ALL names in tool-names.ts.
  it('classifies Execute as shell', () => {
    expect(classifyToolName('Execute')).toBe('shell');
  });
  it('classifies run_terminal_command as shell', () => {
    expect(classifyToolName('run_terminal_command')).toBe('shell');
  });
  it('classifies apply_patch as edit (not mcp)', () => {
    expect(classifyToolName('apply_patch')).toBe('edit');
  });
  it('classifies web_search_call as search (not mcp)', () => {
    expect(classifyToolName('web_search_call')).toBe('search');
  });
  it('classifies request_user_input as ask', () => {
    expect(classifyToolName('request_user_input')).toBe('ask');
  });
});

describe('generateHandoffMarkdown battle-test rendering', () => {
  it('tildifies only the actual home directory boundary', () => {
    const home = os.homedir();
    const childPath = path.join(home, 'project/file.ts');
    const siblingPath = `${home}-sibling/project/file.ts`;

    expect(safePath(home)).toBe('~');
    expect(safePath(childPath).replaceAll('\\', '/')).toBe('~/project/file.ts');
    expect(safePath(siblingPath)).toBe(siblingPath);
  });

  it('renders home-relative paths, UTC timestamps, sub-minute active time, and a larger final assistant answer', () => {
    const home = os.homedir();
    const cwd = path.join(home, 'project');
    const longFinal = `${'final '.repeat(150)}SENTINEL_FINAL_STATE`;
    const markdown = generateHandoffMarkdown(
      {
        id: 'renderer-session',
        source: 'codex',
        cwd,
        repo: 'user/project',
        lines: 2,
        bytes: 100,
        createdAt: new Date('2026-04-15T10:00:00.000Z'),
        updatedAt: new Date('2026-04-15T10:00:24.000Z'),
        originalPath: path.join(home, '.codex', 'sessions', 'rollout.jsonl'),
      },
      [
        { role: 'user', content: 'Fix the renderer', timestamp: new Date('2026-04-15T10:00:01.000Z') },
        { role: 'assistant', content: longFinal, timestamp: new Date('2026-04-15T10:00:24.000Z') },
      ],
      [path.join(cwd, 'src/render.ts'), path.join(home, '.codex', 'config.toml')],
      [],
      [],
      { activeTimeMs: 24_587 },
      getPreset('standard'),
    );

    const normalizedMarkdown = markdown.replaceAll('\\', '/');
    expect(normalizedMarkdown).toContain('~/.codex/sessions/rollout.jsonl');
    expect(normalizedMarkdown).toContain('`./src/render.ts`');
    expect(normalizedMarkdown).toContain('`~/.codex/config.toml`');
    expect(markdown).toContain('2026-04-15 10:00:24 UTC');
    expect(markdown).toContain('| **Active Time** | 25 sec |');
    expect(markdown).toContain('SENTINEL_FINAL_STATE');
  });

  it('renders timeline activity before grouped tool activity', () => {
    const markdown = generateHandoffMarkdown(
      {
        id: 'timeline-session',
        source: 'gemini',
        cwd: '/tmp/project',
        lines: 3,
        bytes: 100,
        createdAt: new Date('2026-04-15T10:00:00.000Z'),
        updatedAt: new Date('2026-04-15T10:00:03.000Z'),
        originalPath: '/tmp/project/session.jsonl',
      },
      [],
      [],
      [],
      [{ name: 'write_file', count: 1, samples: [{ summary: 'write login.ts' }] }],
      undefined,
      getPreset('standard'),
      'inline',
      [
        { kind: 'message', sequence: 0, role: 'user', content: 'Create login.ts' },
        { kind: 'tool_call', sequence: 1, toolName: 'write_file', arguments: { file_path: 'login.ts' } },
        { kind: 'message', sequence: 2, role: 'assistant', content: 'Done.' },
      ],
    );

    expect(markdown.indexOf('## Recent Conversation')).toBeLessThan(markdown.indexOf('## Tool Activity'));
    expect(markdown.indexOf('Tool Call: write_file')).toBeLessThan(markdown.indexOf('### Write'));
  });
});
