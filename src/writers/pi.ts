import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SessionContext } from '../types/index.js';
import { homeDir } from '../utils/parser-helpers.js';
import type { NativeWriteResult } from './jcode.js';
import { translateToolCallForTarget } from './tool-translator.js';

function getPiSessionsDir(): string {
  const explicit = process.env.PI_CODING_AGENT_SESSION_DIR?.trim();
  if (explicit) return path.resolve(explicit);
  const agentDir = process.env.PI_CODING_AGENT_DIR?.trim();
  if (agentDir) return path.join(path.resolve(agentDir), 'sessions');
  return path.join(homeDir(), '.pi', 'agent', 'sessions');
}

export function encodePiSessionBucket(cwd: string): string {
  const resolved = path.resolve(cwd || process.cwd());
  const escaped = resolved.replace(/^[/\\]+/, '').replace(/[/\\:]/g, '-');
  return `--${escaped}--`;
}

export function buildPiV3Records(context: SessionContext, sessionId: string, cwd: string): Record<string, unknown>[] {
  const fallbackDate = context.session.createdAt ?? new Date();
  const fallbackTs = fallbackDate.toISOString();
  const model = context.session.model || 'unknown';

  const records: Record<string, unknown>[] = [
    {
      type: 'session',
      version: 3,
      id: sessionId,
      timestamp: fallbackTs,
      cwd,
    },
  ];

  let parentId: string | null = null;
  let reasoningEmitted = false;
  const zeroUsage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };

  for (const msg of context.recentMessages) {
    const id = crypto.randomBytes(4).toString('hex');
    const msgDate = msg.timestamp ?? fallbackDate;
    const timestamp = msgDate.toISOString();

    if (msg.role === 'user') {
      records.push({
        type: 'message',
        id,
        parentId,
        timestamp,
        message: { role: 'user', content: msg.content, timestamp: msgDate.getTime() },
      });
      parentId = id;
      continue;
    }

    const contentBlocks: Array<Record<string, unknown>> = [];
    if (!reasoningEmitted && context.sessionNotes?.reasoning?.length) {
      reasoningEmitted = true;
      for (const thought of context.sessionNotes.reasoning) {
        if (thought.trim()) {
          contentBlocks.push({ type: 'thinking', thinking: thought.trim() });
        }
      }
    }
    if (msg.content.trim()) {
      contentBlocks.push({ type: 'text', text: msg.content });
    }
    const emittedCalls: Array<{ id: string; name: string; result?: string; success?: boolean }> = [];
    for (const tc of msg.toolCalls ?? []) {
      const translated = translateToolCallForTarget(tc, 'pi');
      const callId = tc.id || `call_${crypto.randomBytes(4).toString('hex')}`;
      contentBlocks.push({
        type: 'toolCall',
        id: callId,
        name: translated.name,
        arguments: translated.arguments,
      });
      emittedCalls.push({
        id: callId,
        name: translated.name,
        result: translated.result,
        success: translated.success,
      });
    }

    records.push({
      type: 'message',
      id,
      parentId,
      timestamp,
      message: {
        role: 'assistant',
        content: contentBlocks,
        provider: 'anthropic',
        model,
        api: 'anthropic-messages',
        stopReason: emittedCalls.length > 0 ? 'toolUse' : 'stop',
        usage: zeroUsage,
        timestamp: msgDate.getTime(),
      },
    });
    parentId = id;

    for (const call of emittedCalls) {
      if (call.result === undefined) continue;
      const resultId = crypto.randomBytes(4).toString('hex');
      records.push({
        type: 'message',
        id: resultId,
        parentId,
        timestamp,
        message: {
          role: 'toolResult',
          toolCallId: call.id,
          toolName: call.name,
          content: [{ type: 'text', text: call.result }],
          isError: call.success === false,
          timestamp: msgDate.getTime(),
        },
      });
      parentId = resultId;
    }
  }

  const compactSummary = context.sessionNotes?.compactSummary?.trim();
  if (compactSummary) {
    const compactId = crypto.randomBytes(4).toString('hex');
    const firstKeptEntryId =
      (records.find((r) => r.type === 'message')?.id as string | undefined) ?? parentId ?? compactId;
    records.push({
      type: 'compaction',
      id: compactId,
      parentId,
      timestamp: new Date().toISOString(),
      summary: compactSummary,
      firstKeptEntryId,
      tokensBefore: 0,
    });
  }

  return records;
}

/**
 * Create a brand-new Pi Coding Agent v3 JSONL session tree.
 * Pi 0.80.6 v3 JSONL session schema. Never modifies existing sessions.
 */
export function writePiNativeSession(context: SessionContext): NativeWriteResult {
  const cwd = path.resolve(context.session.cwd || process.cwd());
  const sessionId = crypto.randomUUID();
  const bucketDir = path.join(getPiSessionsDir(), encodePiSessionBucket(cwd));
  fs.mkdirSync(bucketDir, { recursive: true });

  const records = buildPiV3Records(context, sessionId, cwd);
  const title = context.session.summary?.trim();
  if (title) {
    const last = records[records.length - 1];
    records.push({
      type: 'session_info',
      id: crypto.randomBytes(4).toString('hex'),
      parentId: (last?.id as string | undefined) ?? null,
      timestamp: (last?.timestamp as string | undefined) ?? new Date().toISOString(),
      name: title,
    });
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filePath = path.join(bucketDir, `${stamp}_${sessionId}.jsonl`);
  fs.writeFileSync(filePath, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, {
    encoding: 'utf-8',
    flag: 'wx',
  });
  return { id: sessionId, path: filePath };
}
