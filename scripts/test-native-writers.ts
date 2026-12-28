/**
 * Developer smoke-test script for native session writers.
 *
 * Detects locally installed CLIs that have a native writer, creates one
 * brand-new synthetic session per tool (never touching existing sessions)
 * containing text, tool calls, reasoning, and compaction summary markers,
 * verifies each is re-discovered and re-extracted by our own parsers,
 * prints a markdown table with modality round-trip results and the exact CLI
 * command to open each session, and records all created artifacts in
 * ~/.continues/native-test-manifest.json so `scripts/clean-native-tests.ts`
 * can remove them cleanly.
 *
 * Usage:
 *   bun run scripts/test-native-writers.ts
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { adapters } from '../src/parsers/registry.js';
import type { SessionContext, SessionSource, UnifiedSession } from '../src/types/index.js';
import { resolveToolBinaryName } from '../src/utils/resume.js';
import { getNativeWriterTools, isVerifiedNativeWriter, writeNativeSession } from '../src/writers/index.js';

export interface NativeTestManifestEntry {
  target: SessionSource;
  id: string;
  path: string;
  createdAt: string;
  previousLastConversation?: { key: string; id: string };
}

const MANIFEST_PATH = path.join(os.homedir(), '.continues', 'native-test-manifest.json');

const TEXT_MARKER = 'SMOKE_TEXT_MARKER';
const TOOL_MARKER = 'SMOKE_TOOL_MARKER';
const REASONING_MARKER = 'SMOKE_REASONING_MARKER';
const COMPACTION_MARKER = 'SMOKE_COMPACTION_MARKER';

async function main(): Promise<void> {
  const writerTools = getNativeWriterTools();
  const cwd = process.cwd();
  const now = new Date();

  const syntheticContext: SessionContext = {
    session: {
      id: `continues-smoke-${now.getTime()}`,
      source: 'claude',
      cwd,
      repo: path.basename(cwd),
      branch: 'main',
      summary: 'CONTINUES NATIVE SMOKE TEST — safe to delete',
      lines: 4,
      bytes: 1024,
      createdAt: new Date(now.getTime() - 60_000),
      updatedAt: now,
      originalPath: path.join(cwd, 'README.md'),
    },
    recentMessages: [
      {
        role: 'user',
        content: `[${TEXT_MARKER}] Synthetic smoke test created by continues --native. Reply with PONG.`,
        timestamp: new Date(now.getTime() - 45_000),
      },
      {
        role: 'assistant',
        content: 'PONG — native session handoff loaded successfully.',
        timestamp: new Date(now.getTime() - 30_000),
        toolCalls: [
          {
            name: 'shell',
            id: 'call_smoke_1',
            arguments: { command: `echo ${TOOL_MARKER}` },
            result: `${TOOL_MARKER} exit 0`,
            success: true,
          },
        ],
      },
    ],
    filesModified: [path.join(cwd, 'README.md')],
    pendingTasks: ['Confirm this session opens in the target CLI, then delete it.'],
    toolSummaries: [
      {
        name: 'shell',
        count: 1,
        samples: [
          {
            summary: `$ echo ${TOOL_MARKER} → exit 0`,
            data: { category: 'shell', command: `echo ${TOOL_MARKER}`, exitCode: 0 },
          },
        ],
      },
    ],
    sessionNotes: {
      reasoning: [`[${REASONING_MARKER}] Checked writer schema before creating smoke test session.`],
      reasoningSteps: [
        {
          stepNumber: 1,
          totalSteps: 1,
          purpose: 'analysis',
          thought: `[${REASONING_MARKER}] Verify round-trip preservation of reasoning notes.`,
          outcome: 'Marker injected into synthetic context',
          nextAction: 'Re-parse with continues adapter',
        },
      ],
      compactSummary: `[${COMPACTION_MARKER}] Earlier turns inspected README.md and verified build setup.`,
    },
    markdown: '# Native Smoke Test\n\nSynthetic session for verifying native writers and modality fidelity.',
  };

  const manifest: NativeTestManifestEntry[] = [];
  const rows: string[] = [
    '| Target | Verified? | Created Session ID | Re-parsed? | Text | Tools | Reasoning | Compaction | Command to test in the real CLI |',
    '| :--- | :---: | :--- | :---: | :---: | :---: | :---: | :---: | :--- |',
  ];

  for (const target of writerTools) {
    const bin = await resolveToolBinaryName(target);
    if (!bin) continue;

    const adapter = adapters[target];
    try {
      let previousLastConversation: { key: string; id: string } | undefined;
      if (target === 'antigravity') {
        const agyRoot = process.env.ANTIGRAVITY_CLI_HOME?.trim()
          ? path.resolve(process.env.ANTIGRAVITY_CLI_HOME.trim())
          : path.join(os.homedir(), '.gemini', 'antigravity-cli');
        const cachePath = path.join(agyRoot, 'cache', 'last_conversations.json');
        if (fs.existsSync(cachePath)) {
          try {
            const map = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as Record<string, string>;
            const matchKey = Object.keys(map).find((k) =>
              process.platform === 'win32' ? k.toLowerCase() === cwd.toLowerCase() : k === cwd,
            );
            if (matchKey && typeof map[matchKey] === 'string') {
              previousLastConversation = { key: matchKey, id: map[matchKey] };
            }
          } catch {
            // Ignore unreadable cache file.
          }
        }
      }

      const created = writeNativeSession(target, syntheticContext);
      if (!created) continue;

      manifest.push({
        target,
        id: created.id,
        path: created.path,
        createdAt: now.toISOString(),
        ...(previousLastConversation ? { previousLastConversation } : {}),
      });

      let reparsed = false;
      let textStatus = 'dropped';
      let toolsStatus = 'dropped';
      let reasoningStatus = 'dropped';
      let compactionStatus = 'dropped';
      try {
        const found = await adapter.parseSessions();
        const match = found.find((s) => s.id === created.id || s.originalPath === created.path);
        reparsed = Boolean(match);
        if (match) {
          const extracted = await adapter.extractContext(match);
          const allMsgText = extracted.recentMessages.map((m) => m.content).join('\n');
          const allToolText = JSON.stringify({
            toolCalls: extracted.recentMessages.flatMap((m) => m.toolCalls ?? []),
            toolSummaries: extracted.toolSummaries,
          });
          const allReasoningText = JSON.stringify({
            reasoning: extracted.sessionNotes?.reasoning ?? [],
            reasoningSteps: extracted.sessionNotes?.reasoningSteps ?? [],
          });
          const compactionText = extracted.sessionNotes?.compactSummary ?? '';

          textStatus = allMsgText.includes(TEXT_MARKER) ? 'preserved' : 'dropped';
          toolsStatus = allToolText.includes(TOOL_MARKER) ? 'preserved' : 'dropped';
          reasoningStatus = allReasoningText.includes(REASONING_MARKER) ? 'preserved' : 'dropped';
          compactionStatus = compactionText.includes(COMPACTION_MARKER) ? 'preserved' : 'dropped';
        }
      } catch {
        reparsed = false;
      }

      const syntheticSession: UnifiedSession = {
        ...syntheticContext.session,
        id: created.id,
        source: target,
        originalPath: created.path,
      };
      const cmd = adapter.resumeCommandDisplay(syntheticSession);
      rows.push(
        `| \`${target}\` | ${isVerifiedNativeWriter(target) ? 'Yes' : 'No'} | \`${created.id}\` | ${reparsed ? 'Yes' : 'No'} | ${textStatus} | ${toolsStatus} | ${reasoningStatus} | ${compactionStatus} | \`${cmd}\` |`,
      );
    } catch (err) {
      rows.push(
        `| \`${target}\` | ${isVerifiedNativeWriter(target) ? 'Yes' : 'No'} | ERROR | No | — | — | — | — | ${(err as Error).message} |`,
      );
    }
  }

  fs.mkdirSync(path.dirname(MANIFEST_PATH), { recursive: true });
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2), 'utf8');

  console.log('\nCreated synthetic native sessions for installed CLIs:\n');
  console.log(rows.join('\n'));
  console.log(`\nManifest written to: ${MANIFEST_PATH}`);
  console.log('Clean up later with: bun run scripts/clean-native-tests.ts\n');
}

await main();
