import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SessionContext } from '../types/index.js';
import { homeDir } from '../utils/parser-helpers.js';
import type { NativeWriteResult } from './jcode.js';
import { translateToolCallForTarget } from './tool-translator.js';

function getTargetThreadsDir(): string {
  const explicitXibeThreads = process.env.XIBE_THREADS_DIR?.trim();
  if (explicitXibeThreads) return path.resolve(explicitXibeThreads);
  const explicitAgenttyThreads = process.env.AGENTTY_THREADS_DIR?.trim();
  if (explicitAgenttyThreads) return path.resolve(explicitAgenttyThreads);

  const explicitXibeHome = process.env.XIBE_HOME?.trim();
  if (explicitXibeHome) return path.join(path.resolve(explicitXibeHome), 'threads');
  const explicitAgenttyHome = process.env.AGENTTY_HOME?.trim();
  if (explicitAgenttyHome) return path.join(path.resolve(explicitAgenttyHome), 'threads');

  const xibeDir = path.join(homeDir(), '.xibe');
  if (fs.existsSync(xibeDir)) return path.join(xibeDir, 'threads');
  return path.join(homeDir(), '.agentty', 'threads');
}

/**
 * Create a brand-new Agentty/Xibe thread (<16-hex-id>.meta.json + <16-hex-id>.jsonl + <16-hex-id>.ofs).
 * Matches real Agentty/Xibe fields observed on disk. Never modifies or overwrites existing threads.
 */
export function writeAgenttyNativeSession(context: SessionContext): NativeWriteResult {
  const threadsDir = getTargetThreadsDir();
  fs.mkdirSync(threadsDir, { recursive: true });

  const id = crypto.randomBytes(8).toString('hex');
  const nowSec = Math.floor(Date.now() / 1000);
  const title = context.session.summary || `Handoff from ${context.session.source}`;
  const workspace = context.session.cwd || process.cwd();
  const firstUser = context.recentMessages.find((m) => m.role === 'user')?.content ?? title;

  const lines: string[] = [];
  const offsets: bigint[] = [];
  let offset = 0n;

  const compactSummary = context.sessionNotes?.compactSummary?.trim();
  let compactions: Array<Record<string, unknown>> | undefined;
  if (compactSummary) {
    // Native Xibe compaction: a wire-only CompactionRecord in <id>.meta.json
    // replaces messages[0..up_to_index) with a synthetic user message carrying
    // `summary` on the provider request. The placeholder line below keeps the
    // summary visible to readers that ignore `compactions`; Xibe substitutes it.
    const summaryLine = {
      id: crypto.randomBytes(8).toString('hex'),
      role: 'user',
      text: `[Imported conversation summary]\n${compactSummary}`,
      timestamp: nowSec,
      tool_calls: [],
    };
    const serialized = `${JSON.stringify(summaryLine)}\n`;
    offsets.push(offset);
    offset += BigInt(Buffer.byteLength(serialized, 'utf-8'));
    lines.push(serialized);
    compactions = [{ up_to_index: 1, summary: compactSummary, created_at: nowSec }];
  }

  let reasoningEmitted = false;
  for (const msg of context.recentMessages) {
    let reasoningSummary: string | undefined;
    if (msg.role === 'assistant' && !reasoningEmitted && context.sessionNotes?.reasoning?.length) {
      reasoningEmitted = true;
      reasoningSummary = context.sessionNotes.reasoning.join('\n').trim();
    }
    const toolCalls =
      msg.role === 'assistant' && msg.toolCalls?.length
        ? msg.toolCalls.map((tc) => {
            const translated = translateToolCallForTarget(tc, 'agentty');
            return {
              id: tc.id || crypto.randomBytes(6).toString('hex'),
              name: translated.name,
              args: translated.arguments,
              ...(translated.result !== undefined ? { output: translated.result } : {}),
              status: translated.success === false ? 'error' : 'completed',
            };
          })
        : [];
    const lineObj: Record<string, unknown> = {
      id: crypto.randomBytes(8).toString('hex'),
      role: msg.role,
      text: msg.content,
      timestamp: msg.timestamp ? Math.floor(msg.timestamp.getTime() / 1000) : nowSec,
      tool_calls: toolCalls,
      ...(reasoningSummary ? { reasoning_summary: reasoningSummary } : {}),
    };
    const serialized = `${JSON.stringify(lineObj)}\n`;
    offsets.push(offset);
    offset += BigInt(Buffer.byteLength(serialized, 'utf-8'));
    lines.push(serialized);
  }

  const ofsBuffer = Buffer.alloc(offsets.length * 8);
  for (let i = 0; i < offsets.length; i += 1) {
    ofsBuffer.writeBigUInt64LE(offsets[i], i * 8);
  }

  const meta = {
    auto_title_ok: true,
    created_at: nowSec,
    id,
    message_count: lines.length,
    preview: firstUser.slice(0, 120),
    title,
    updated_at: nowSec,
    workspace,
    ...(compactions ? { compactions } : {}),
    ...(context.session.model ? { model: context.session.model } : {}),
  };

  const metaPath = path.join(threadsDir, `${id}.meta.json`);
  const jsonlPath = path.join(threadsDir, `${id}.jsonl`);
  const ofsPath = path.join(threadsDir, `${id}.ofs`);

  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), { encoding: 'utf-8', flag: 'wx' });
  fs.writeFileSync(jsonlPath, lines.join(''), { encoding: 'utf-8', flag: 'wx' });
  fs.writeFileSync(ofsPath, ofsBuffer, { flag: 'wx' });

  return { id, path: jsonlPath };
}
