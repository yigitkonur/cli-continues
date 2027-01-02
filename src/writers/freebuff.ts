import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SessionContext } from '../types/index.js';
import { homeDir } from '../utils/parser-helpers.js';
import type { NativeWriteResult } from './jcode.js';
import { translateToolCallForTarget } from './tool-translator.js';

function getManicodeHome(): string {
  const configured = process.env.MANICODE_HOME?.trim() || process.env.FREEBUFF_HOME?.trim();
  return configured ? path.resolve(configured) : path.join(homeDir(), '.config', 'manicode');
}

function projectSlug(cwd: string): string {
  const base = path.basename(cwd || process.cwd()).trim();
  return base.replace(/[<>:"/\\|?*]/g, '_') || 'project';
}

function formatClock(date: Date): string {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/**
 * FNV-1a fingerprint identical to freebuff's `messageFingerprint`
 * (packages/agent-runtime/src/conversation-summary.ts): the compaction
 * summary's `anchor` must match a stored history message or the runtime
 * discards the summary on resume.
 */
function messageFingerprint(message: { role: string; content: unknown }): string {
  const toolCallId = (message as { toolCallId?: string }).toolCallId ?? '';
  const text = [message.role, message.role === 'tool' ? toolCallId : '', JSON.stringify(message.content)].join(
    String.fromCharCode(0),
  );
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${(hash >>> 0).toString(16)}:${text.length}`;
}

/**
 * Create a brand-new Freebuff chat directory under ~/.config/manicode/projects/<slug>/chats/<iso-id>/.
 * Writes both chat-messages.json (TUI display) and run-state.json mainAgentState.messageHistory (LLM context).
 * Never modifies or overwrites existing chats.
 */
export function writeFreebuffNativeSession(context: SessionContext): NativeWriteResult {
  const root = getManicodeHome();
  const cwd = context.session.cwd || process.cwd();
  const now = new Date();
  const nowMs = now.getTime();
  const id = now.toISOString().replace(/:/g, '-');
  const chatDir = path.join(root, 'projects', projectSlug(cwd), 'chats', id);
  fs.mkdirSync(chatDir, { recursive: true });

  const title = context.session.summary || `Handoff from ${context.session.source}`;
  const compactSummary = context.sessionNotes?.compactSummary?.trim();
  const messages: Array<Record<string, unknown>> = [];

  let reasoningEmitted = false;
  for (let idx = 0; idx < context.recentMessages.length; idx += 1) {
    const msg = context.recentMessages[idx];
    const msgDate = msg.timestamp ?? now;
    const msgMs = msgDate.getTime() + idx;
    if (msg.role === 'user') {
      messages.push({
        id: `user-${msgMs}`,
        variant: 'user',
        content: msg.content,
        timestamp: formatClock(msgDate),
      });
      continue;
    }
    const blocks: Array<Record<string, unknown>> = [];
    if (!reasoningEmitted && context.sessionNotes?.reasoning?.length) {
      reasoningEmitted = true;
      for (const thought of context.sessionNotes.reasoning) {
        if (thought.trim()) {
          blocks.push({ type: 'thinking', content: thought.trim() });
        }
      }
    }
    if (msg.content.trim()) {
      blocks.push({ type: 'text', content: msg.content, textType: 'text' });
    }
    for (const tc of msg.toolCalls ?? []) {
      const translated = translateToolCallForTarget(tc, 'freebuff');
      blocks.push({
        type: 'tool',
        toolName: translated.name,
        toolCallId: tc.id || `call_${msgMs}_${crypto.randomBytes(3).toString('hex')}`,
        input: translated.arguments,
        ...(translated.result !== undefined ? { output: translated.result } : {}),
        ...(translated.success === false ? { isError: true } : {}),
      });
    }
    messages.push({
      id: `ai-${msgMs}-${crypto.randomBytes(6).toString('hex')}`,
      variant: 'ai',
      content: '',
      blocks,
      timestamp: formatClock(msgDate),
      isComplete: true,
    });
  }

  const messageHistory = context.recentMessages.map((msg, idx) => ({
    role: msg.role,
    content: [{ type: 'text', text: msg.content }],
    sentAt: (msg.timestamp?.getTime() ?? nowMs) + idx,
    ...(msg.role === 'user' ? { tags: ['USER_PROMPT'], keepDuringTruncation: true } : {}),
  }));

  const messagesJson = JSON.stringify(messages, null, 2);
  const firstPrompt = context.recentMessages.find((m) => m.role === 'user')?.content ?? title;

  fs.writeFileSync(path.join(chatDir, 'chat-title.txt'), title, { encoding: 'utf-8', flag: 'wx' });
  fs.writeFileSync(path.join(chatDir, 'chat-messages.json'), messagesJson, { encoding: 'utf-8', flag: 'wx' });
  fs.writeFileSync(
    path.join(chatDir, 'chat-meta.json'),
    JSON.stringify({
      messageCount: messages.length,
      firstPrompt: firstPrompt.slice(0, 120),
      messagesSize: Buffer.byteLength(messagesJson, 'utf-8'),
      messagesMtimeMs: nowMs,
    }),
    { encoding: 'utf-8', flag: 'wx' },
  );
  fs.writeFileSync(
    path.join(chatDir, 'run-state.json'),
    JSON.stringify({
      sessionState: {
        fileContext: {
          projectRoot: cwd,
          cwd,
          fileTree: [],
          fileTokenScores: {},
          tokenCallers: {},
          knowledgeFiles: {},
          userKnowledgeFiles: {},
          agentTemplates: {},
          customToolDefinitions: {},
          skills: {},
          includeHomeSkills: false,
          gitChanges: {},
          changesSinceLastChat: {},
          shellConfigFiles: {},
          systemInfo: {},
        },
        mainAgentState: {
          agentId: 'main-agent',
          agentType: 'base3-free',
          agentContext: {},
          ancestorRunIds: [],
          childRunIds: [],
          creditsUsed: 0,
          directCreditsUsed: 0,
          lastActivityAt: nowMs,
          messageHistory,
          // Native compaction slot (ConversationSummary in session-state.ts):
          // staged on mainAgentState and applied by the runtime on the next
          // request; chat-messages.json carries no compaction record.
          ...(compactSummary && messageHistory.length > 0
            ? {
                compactionSummary: {
                  id: crypto.randomUUID(),
                  text: compactSummary,
                  coveredMessages: messageHistory.length,
                  anchor: messageFingerprint(messageHistory[messageHistory.length - 1]),
                  createdAt: nowMs,
                },
              }
            : {}),
          runId: crypto.randomUUID(),
          stepsRemaining: 25,
          subagents: [],
          systemPrompt: '',
          toolDefinitions: {},
        },
      },
    }),
    { encoding: 'utf-8', flag: 'wx' },
  );

  return { id, path: chatDir };
}
