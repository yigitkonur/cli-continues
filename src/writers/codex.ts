import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SessionContext } from '../types/index.js';
import { homeDir } from '../utils/parser-helpers.js';
import type { NativeWriteResult } from './jcode.js';
import { translateToolCallForTarget } from './tool-translator.js';

function buildApplyPatchInput(args: Record<string, unknown>): string | undefined {
  // A Codex-source apply_patch call keeps its original patch text in `input`;
  // reuse it verbatim so multi-hunk patches survive multi-hop continues.
  if (typeof args.input === 'string' && args.input.includes('***')) return args.input;
  const filePath = typeof args.path === 'string' ? args.path : '';
  if (!filePath) return undefined;
  const lines = ['*** Begin Patch'];
  if (typeof args.old_string === 'string' || typeof args.new_string === 'string') {
    lines.push(`*** Update File: ${filePath}`, '@@');
    for (const l of String(args.old_string ?? '').split('\n')) lines.push(`-${l}`);
    for (const l of String(args.new_string ?? '').split('\n')) lines.push(`+${l}`);
  } else {
    lines.push(`*** Add File: ${filePath}`);
    for (const l of String(args.content ?? '').split('\n')) lines.push(`+${l}`);
  }
  lines.push('*** End Patch');
  return lines.join('\n');
}

function getCodexHome(): string {
  const configured = process.env.CODEX_HOME?.trim();
  return configured ? path.resolve(configured) : path.join(homeDir(), '.codex');
}

/**
 * Create a brand-new Codex CLI rollout JSONL under $CODEX_HOME/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl.
 * Codex CLI 0.144.x rollout JSONL schema. Never modifies existing sessions.
 */
export function writeCodexNativeSession(context: SessionContext): NativeWriteResult {
  const cwd = path.resolve(context.session.cwd || process.cwd());
  const sessionId = crypto.randomUUID();
  const now = new Date();
  const fallbackTs = now.toISOString();

  const yyyy = String(now.getUTCFullYear());
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(now.getUTCDate()).padStart(2, '0');
  const stamp = fallbackTs.replace(/:/g, '-').replace(/\.\d{3}Z$/, '');

  const dayDir = path.join(getCodexHome(), 'sessions', yyyy, mm, dd);
  fs.mkdirSync(dayDir, { recursive: true });

  const lines: string[] = [
    JSON.stringify({
      timestamp: fallbackTs,
      type: 'session_meta',
      payload: {
        session_id: sessionId,
        id: sessionId,
        timestamp: fallbackTs,
        cwd,
        originator: 'continues',
        cli_version: '0.144.4',
        source: 'cli',
        model_provider: 'openai',
        history_mode: 'legacy',
      },
    }),
  ];

  const compactSummary = context.sessionNotes?.compactSummary?.trim();
  if (compactSummary) {
    lines.push(
      JSON.stringify({
        timestamp: fallbackTs,
        type: 'compacted',
        payload: { message: compactSummary, replacement_history: [] },
      }),
    );
  }

  let reasoningEmitted = false;
  for (const msg of context.recentMessages) {
    const timestamp = msg.timestamp ? msg.timestamp.toISOString() : fallbackTs;
    if (msg.role === 'user') {
      lines.push(
        JSON.stringify({ timestamp, type: 'event_msg', payload: { type: 'user_message', message: msg.content } }),
      );
      lines.push(
        JSON.stringify({
          timestamp,
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: msg.content }] },
        }),
      );
    } else {
      if (!reasoningEmitted && context.sessionNotes?.reasoning?.length) {
        reasoningEmitted = true;
        for (const thought of context.sessionNotes.reasoning) {
          if (thought.trim()) {
            lines.push(
              JSON.stringify({
                timestamp,
                type: 'event_msg',
                payload: { type: 'agent_reasoning', message: thought.trim() },
              }),
            );
          }
        }
      }
      if (msg.content.trim()) {
        lines.push(
          JSON.stringify({ timestamp, type: 'event_msg', payload: { type: 'agent_message', message: msg.content } }),
        );
        lines.push(
          JSON.stringify({
            timestamp,
            type: 'response_item',
            payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: msg.content }] },
          }),
        );
      }
      for (const tc of msg.toolCalls ?? []) {
        const translated = translateToolCallForTarget(tc, 'codex');
        const callId = tc.id || `call_${crypto.randomBytes(6).toString('hex')}`;
        const patchInput = translated.name === 'apply_patch' ? buildApplyPatchInput(translated.arguments) : undefined;
        if (patchInput !== undefined) {
          lines.push(
            JSON.stringify({
              timestamp,
              type: 'response_item',
              payload: {
                type: 'custom_tool_call',
                name: 'apply_patch',
                call_id: callId,
                input: patchInput,
              },
            }),
          );
          if (tc.result !== undefined) {
            lines.push(
              JSON.stringify({
                timestamp,
                type: 'response_item',
                payload: { type: 'custom_tool_call_output', call_id: callId, output: tc.result },
              }),
            );
          }
          continue;
        }
        lines.push(
          JSON.stringify({
            timestamp,
            type: 'response_item',
            payload: {
              type: 'function_call',
              name: translated.name,
              call_id: callId,
              arguments: JSON.stringify(translated.arguments),
            },
          }),
        );
        if (tc.result !== undefined) {
          lines.push(
            JSON.stringify({
              timestamp,
              type: 'response_item',
              payload: { type: 'function_call_output', call_id: callId, output: tc.result },
            }),
          );
        }
      }
    }
  }

  const filePath = path.join(dayDir, `rollout-${stamp}-${sessionId}.jsonl`);
  fs.writeFileSync(filePath, `${lines.join('\n')}\n`, { encoding: 'utf-8', flag: 'wx' });
  return { id: sessionId, path: filePath };
}
