import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SessionContext } from '../types/index.js';
import { homeDir } from '../utils/parser-helpers.js';
import { translateToolCallForTarget } from './tool-translator.js';

export interface NativeWriteResult {
  id: string;
  path: string;
}

function getJcodeHome(): string {
  const configured = process.env.JCODE_HOME?.trim();
  return configured ? path.resolve(configured) : path.join(homeDir(), '.jcode');
}

/**
 * Create a brand-new JCode session JSON file under ~/.jcode/sessions/.
 * Matches real JCode snapshot fields observed on disk. Never modifies existing sessions.
 */
export function writeJcodeNativeSession(context: SessionContext): NativeWriteResult {
  const root = getJcodeHome();
  const sessionsDir = path.join(root, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });

  const ts = Date.now();
  const rand = crypto.randomBytes(8).toString('hex');
  const shortTag = rand.slice(0, 4);
  const id = `session_handoff_${ts}_${rand}`;
  const nowIso = new Date().toISOString();
  const title = context.session.summary || `Handoff from ${context.session.source}`;
  const workingDir = context.session.cwd || process.cwd();

  let reasoningEmitted = false;
  const messages: Array<Record<string, unknown>> = [];

  for (let idx = 0; idx < context.recentMessages.length; idx += 1) {
    const msg = context.recentMessages[idx];
    const timestamp = msg.timestamp ? msg.timestamp.toISOString() : nowIso;
    const content: Array<Record<string, unknown>> = [];

    if (msg.role === 'assistant' && !reasoningEmitted && context.sessionNotes?.reasoning?.length) {
      reasoningEmitted = true;
      for (const thought of context.sessionNotes.reasoning) {
        if (thought.trim()) {
          content.push({ type: 'reasoning', text: thought.trim() });
        }
      }
    }

    if (msg.content.trim()) {
      content.push({ type: 'text', text: msg.content });
    }

    const toolResults: Array<Record<string, unknown>> = [];
    if (msg.role === 'assistant') {
      for (const tc of msg.toolCalls ?? []) {
        const translated = translateToolCallForTarget(tc, 'jcode');
        const callId = translated.id || `call_${ts}_${idx}_${crypto.randomBytes(3).toString('hex')}`;
        content.push({
          type: 'tool_use',
          id: callId,
          name: translated.name,
          input: translated.arguments,
        });
        if (translated.result !== undefined) {
          toolResults.push({
            type: 'tool_result',
            tool_use_id: callId,
            content: translated.result,
            is_error: translated.success === false,
          });
        }
      }
    }

    messages.push({
      id: `message_${ts}_${idx}`,
      role: msg.role,
      content,
      timestamp,
    });

    if (toolResults.length > 0) {
      messages.push({
        id: `message_${ts}_${idx}_results`,
        role: 'user',
        content: toolResults,
        timestamp,
      });
    }
  }

  const sessionObj = {
    id,
    short_name: `hf${shortTag}`,
    parent_id: null,
    fork_depth: 0,
    fork_max_depth: 5,
    title,
    created_at: nowIso,
    updated_at: nowIso,
    last_active_at: nowIso,
    last_pid: null,
    working_dir: workingDir,
    provider_key: null,
    model: context.session.model ?? null,
    model_usage_turn_id: null,
    reasoning_effort: null,
    route_api_method: '',
    status: 'Closed',
    saved: true,
    is_canary: false,
    is_debug: false,
    env_snapshots: [],
    messages,
  };

  const filePath = path.join(sessionsDir, `${id}.json`);
  fs.writeFileSync(filePath, JSON.stringify(sessionObj, null, 2), { encoding: 'utf-8', flag: 'wx' });

  const compactSummary = context.sessionNotes?.compactSummary?.trim();
  if (compactSummary) {
    const todosDir = path.join(root, 'todos');
    fs.mkdirSync(todosDir, { recursive: true });
    fs.writeFileSync(
      path.join(todosDir, `${id}-plan.json`),
      JSON.stringify({ title: 'Imported Summary', user_intention: compactSummary }, null, 2),
      { encoding: 'utf-8', flag: 'wx' },
    );
  }

  return { id, path: filePath };
}
