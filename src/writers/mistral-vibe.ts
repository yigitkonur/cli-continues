import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SessionContext } from '../types/index.js';
import { homeDir } from '../utils/parser-helpers.js';
import type { NativeWriteResult } from './jcode.js';
import { translateToolCallForTarget } from './tool-translator.js';

function getVibeHome(): string {
  const configured = process.env.VIBE_HOME?.trim();
  return configured ? path.resolve(configured) : path.join(homeDir(), '.vibe');
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf-8').digest('hex');
}

function writeCanonicalFile(filePath: string, value: unknown): { canonical: string; sha256: string } {
  const canonical = canonicalJson(value);
  fs.writeFileSync(filePath, `${canonical}\n`, { encoding: 'utf-8', flag: 'wx' });
  return { canonical, sha256: sha256Hex(canonical) };
}

function writeChunk(chunksDir: string, value: unknown): string {
  const canonical = canonicalJson(value);
  const hash = sha256Hex(canonical);
  const chunkPath = path.join(chunksDir, `${hash}.json`);
  if (!fs.existsSync(chunkPath)) {
    fs.writeFileSync(chunkPath, `${canonical}\n`, { encoding: 'utf-8', flag: 'wx' });
  }
  return hash;
}

/**
 * Create a brand-new Mistral Vibe 3.x unified session store under
 * $VIBE_HOME/logs/session/unified/<uuid>/ (mistral.vibe.unified-session-store/v1, minor 10).
 * Writes directly in the unified format so Vibe opens it immediately without legacy migration
 * or duplicate session creation. Never modifies existing sessions.
 */
export function writeMistralVibeNativeSession(context: SessionContext): NativeWriteResult {
  const cwd = path.resolve(context.session.cwd || process.cwd());
  const sessionId = crypto.randomUUID();
  const createdAt = context.session.createdAt ?? context.session.updatedAt ?? new Date();
  const updatedAt = context.session.updatedAt ?? createdAt;
  const createdMs = createdAt.getTime();
  const updatedMs = Math.max(createdMs, updatedAt.getTime());
  const createdIso = createdAt.toISOString();
  const updatedIso = updatedAt.toISOString();

  const sessionDir = path.join(getVibeHome(), 'logs', 'session', 'unified', sessionId);
  const generation = '0000000000000001';
  const genDir = path.join(sessionDir, 'generations', generation);
  const chunksDir = path.join(sessionDir, 'chunks');
  const journalDir = path.join(sessionDir, 'journal');
  fs.mkdirSync(genDir, { recursive: true });
  fs.mkdirSync(chunksDir, { recursive: true });
  fs.mkdirSync(journalDir, { recursive: true });

  const messages = context.recentMessages.filter((m) => m.content.trim().length > 0 || (m.toolCalls ?? []).length > 0);
  const compactSummary = context.sessionNotes?.compactSummary?.trim();
  const checkpointMessages: Array<Record<string, unknown>> = [];
  if (compactSummary) {
    // Native compaction view (observed in real vibe sessions): an injection
    // opener, the preserved user messages, then a closer carrying the summary
    // inside <compaction_summary> tags.
    checkpointMessages.push({
      message: {
        content: [
          {
            text: 'You are continuing a trajectory after a context compaction.\n\nHere are some of the most recent previous user messages, preserved verbatim where possible. Treat them as prior context, not as new requests.\n\n<previous_user_messages>',
            type: 'text',
          },
        ],
        role: 'user',
      },
      source: 'injection',
      turn_index: 0,
    });
    for (const msg of messages) {
      if (msg.role !== 'user' || !msg.content.trim()) continue;
      checkpointMessages.push({
        message: {
          content: [{ text: msg.content, type: 'text' }],
          role: 'user',
        },
        source: 'history',
        turn_index: 0,
      });
    }
    checkpointMessages.push({
      message: {
        content: [
          {
            text: `</previous_user_messages>\n\nHere is a summary of what has happened so far:\n\n<compaction_summary>\n${compactSummary}\n</compaction_summary>`,
            type: 'text',
          },
        ],
        role: 'user',
      },
      source: 'injection',
      turn_index: 0,
    });
  } else {
    for (const msg of messages) {
      if (msg.content.trim()) {
        checkpointMessages.push({
          message: {
            content: [{ text: msg.content, type: 'text' }],
            role: msg.role,
          },
          source: 'history',
          turn_index: 0,
        });
      }
    }
  }

  const historyEntries: Array<Record<string, unknown>> = [];
  let entryIdx = 1;
  const nextEntryId = () => `imported-${entryIdx++}`;

  if (compactSummary) {
    // Native compaction marker observed in real vibe projection chunks.
    historyEntries.push({
      createdAt: createdMs,
      details: { attempt: 1, summaryLength: compactSummary.length, trigger: 'imported' },
      generationStatus: 'completed',
      id: `checkpoint-compaction-${crypto.randomUUID()}`,
      inputEntryId: null,
      kind: 'compaction',
      message: 'Context compacted',
      relatedEntryId: null,
      sessionId,
      turnId: `turn-${crypto.randomBytes(16).toString('hex')}`,
      type: 'checkpoint',
      updatedAt: createdMs,
    });
    // Keep a plain-text copy of the summary in history so parsers that only
    // read projection entries can still recover it.
    historyEntries.push({
      content: [{ text: `[Imported conversation summary]\n${compactSummary}`, type: 'text' }],
      createdAt: createdMs,
      generationStatus: 'completed',
      id: nextEntryId(),
      inputEntryId: null,
      relatedEntryId: null,
      role: 'user',
      sessionId,
      source: 'harness',
      turnId: null,
      type: 'message',
      updatedAt: createdMs,
    });
  }

  let reasoningEmitted = false;
  for (let idx = 0; idx < messages.length; idx += 1) {
    const msg = messages[idx];
    const ts = msg.timestamp?.getTime() ?? createdMs + idx;

    if (msg.role === 'assistant' && !reasoningEmitted && context.sessionNotes?.reasoning?.length) {
      reasoningEmitted = true;
      for (const thought of context.sessionNotes.reasoning) {
        if (!thought.trim()) continue;
        historyEntries.push({
          createdAt: ts,
          generationStatus: 'completed',
          id: nextEntryId(),
          inputEntryId: null,
          relatedEntryId: null,
          sessionId,
          text: thought.trim(),
          turnId: null,
          type: 'reasoning',
          updatedAt: ts,
        });
      }
    }

    if (msg.content.trim()) {
      const base: Record<string, unknown> = {
        content: [{ text: msg.content, type: 'text' }],
        createdAt: ts,
        generationStatus: 'completed',
        id: nextEntryId(),
        inputEntryId: null,
        relatedEntryId: null,
        role: msg.role,
        sessionId,
        source: 'harness',
        turnId: null,
        type: 'message',
        updatedAt: ts,
      };
      if (msg.role === 'assistant') {
        base.outcome = { type: 'committed' };
      }
      historyEntries.push(base);
    }

    if (msg.role === 'assistant') {
      for (const tc of msg.toolCalls ?? []) {
        const translated = translateToolCallForTarget(tc, 'mistral-vibe');
        historyEntries.push({
          createdAt: ts,
          detail: {
            callId: tc.id || `call_${crypto.randomBytes(6).toString('hex')}`,
            input: translated.arguments,
            kind: 'tool',
            toolName: translated.name,
          },
          generationStatus: 'completed',
          id: nextEntryId(),
          inputEntryId: null,
          relatedEntryId: null,
          sessionId,
          state: {
            outputText: tc.result ?? '',
            status: tc.success === false ? 'error' : 'completed',
          },
          turnId: null,
          type: 'effect',
          updatedAt: ts,
        });
      }
    }
  }

  const checkpointChunkHash = writeChunk(chunksDir, checkpointMessages);
  const projectionChunkHash = writeChunk(chunksDir, historyEntries);

  const checkpointDoc = {
    checkpoint_version: 1,
    compaction_count: compactSummary ? 1 : 0,
    context: { messages: [] },
    notifications: [],
    turn: { type: 'idle' },
  };
  const { sha256: checkpointSha } = writeCanonicalFile(path.join(genDir, 'checkpoint.json'), checkpointDoc);

  const title = context.session.summary || `Handoff from ${context.session.source}`;
  const firstUser = messages.find((m) => m.role === 'user')?.content?.trim() ?? '';
  const preview = (firstUser || title).slice(0, 200);

  const projectionDoc = {
    projection_state_version: 1,
    session_id: sessionId,
    snapshot_sequence: 0,
    watermark: 0,
    snapshot: {
      activeCallbacks: [],
      format: 'harness.public-session-state/v1',
      history: {
        cursor: { after: null, before: null },
        entries: [],
        range: 'latest',
      },
      latestTurn: null,
      session: {
        contextUsage: null,
        createdAt: createdMs,
        id: sessionId,
        parentSessionId: null,
        preview,
        rootSessionId: sessionId,
        status: { type: 'idle' },
        title,
        titleSource: 'manual',
        tokenUsage: null,
        updatedAt: updatedMs,
      },
      turnQueue: {
        items: [],
        maxItems: 32,
        paused: false,
      },
    },
  };
  const { sha256: projectionSha } = writeCanonicalFile(path.join(genDir, 'projection-state.json'), projectionDoc);

  const runtimeDoc = {
    actions: [],
    callbacks: [],
    children: [],
    command_receipts: [],
    core_capabilities: null,
    core_last_input_id: 0,
    core_plugins: null,
    core_settings: null,
    core_system_instructions: null,
    core_task_id: null,
    identity: {
      depth: 0,
      kind: 'root',
      parent_session_id: null,
      root_session_id: sessionId,
      session_id: sessionId,
    },
    import_provenance: null,
    lifecycle: { type: 'active' },
    parent_command_receipts: {},
    pending_transition: null,
    plugin_lock: { lock_version: 1, plugins: [], snapshot_digest: null },
    processes: [],
    provider_operations: [],
    runtime_state_version: 3,
    session_id: sessionId,
    session_metadata: {
      active_model: null,
      agent_name: null,
      approval_policy: null,
      completion_catalogue: null,
      cwd,
      external_import: null,
      hook_bindings: [],
      origin_cwd: null,
      parent_session_id: null,
      reasoning_effort: null,
      root_session_id: sessionId,
      subagent_policy_ceiling_digest: null,
      subagent_spawn_key: null,
      subagent_template_digest: null,
    },
    snapshot_sequence: 0,
    storage_lifetime: 'persistent',
    subagents: null,
    submitted_process_notifications: [],
  };
  const { sha256: runtimeSha } = writeCanonicalFile(path.join(genDir, 'runtime-state.json'), runtimeDoc);

  const journalRel = `journal/${generation}.jsonl`;
  const journalPath = path.join(sessionDir, journalRel);
  fs.writeFileSync(journalPath, '', { encoding: 'utf-8', flag: 'wx' });

  const manifestDoc = {
    checkpoint: {
      checkpoint_version: 1,
      chunks: [checkpointChunkHash],
      path: 'checkpoint.json',
      sha256: checkpointSha,
    },
    created_at: updatedIso,
    execution_state: 'quiescent',
    generation,
    interop_export: null,
    manifest_version: 1,
    projection_state: {
      chunks: [projectionChunkHash],
      path: 'projection-state.json',
      sha256: projectionSha,
    },
    recovery_journal_segment: {
      first_sequence: 1,
      path: journalRel,
    },
    runtime_state: {
      path: 'runtime-state.json',
      sha256: runtimeSha,
    },
    session_id: sessionId,
    snapshot_sequence: 0,
  };
  const { sha256: manifestSha } = writeCanonicalFile(path.join(genDir, 'manifest.json'), manifestDoc);

  const currentDoc = {
    generation,
    manifest_sha256: manifestSha,
    session_id: sessionId,
    snapshot_sequence: 0,
    store_format: 'mistral.vibe.unified-session-store/v1',
    store_format_minor: 10,
  };
  const { sha256: currentSha } = writeCanonicalFile(path.join(sessionDir, 'CURRENT'), currentDoc);

  let username = 'continues';
  try {
    username = os.userInfo().username || username;
  } catch {
    // Keep fallback username.
  }

  const metaDoc = {
    session_id: sessionId,
    parent_session_id: null,
    start_time: createdIso,
    end_time: updatedIso,
    git_commit: null,
    git_branch: context.session.branch ?? null,
    environment: { working_directory: cwd },
    origin_directory: cwd,
    username,
    child_sessions: [],
    loops: [],
    title,
    title_source: 'manual',
    bumped_at: null,
    pinned_at: null,
    archived_at: null,
    unseen_at: null,
    seen_at: updatedIso,
    experiments: null,
    config: context.session.model ? { active_model: context.session.model, model_name: context.session.model } : {},
    runtime_path: 'session_api',
    context_tokens: null,
    context_tokens_position: null,
    runtime: 'local',
    first_prompt_preview: preview || null,
    import_provenance: {
      source_format: context.session.source,
      source_session_id: context.session.id,
    },
    created_worktree: null,
    project: null,
    artifacts: [],
    dismissed_artifacts: [],
    worktrees: [],
    owed_replies: [],
    retried_turn_ids: [],
    awaiting_answer_from: null,
    spawned_by_session_id: null,
    started_by_session_id: null,
    earlier_session_ids: [],
    cleared_into: null,
    started_session_ids: [],
    pending_context_notes: [],
    repository_root: cwd,
    checkout_root: cwd,
    skill_pins: [],
  };
  fs.writeFileSync(path.join(sessionDir, 'meta.json'), JSON.stringify(metaDoc, null, 2), {
    encoding: 'utf-8',
    flag: 'wx',
  });

  const journalStat = fs.statSync(journalPath);
  const listingDoc = {
    summary_version: 1,
    entry: {
      session_id: sessionId,
      key: {
        current_sha256: currentSha,
        journal_path: journalRel,
        journal_size: journalStat.size,
        journal_mtime_ns: String(BigInt(Math.round(journalStat.mtimeMs)) * 1_000_000n),
      },
      session: {
        id: sessionId,
        rootSessionId: sessionId,
        parentSessionId: null,
        title,
        titleSource: 'manual',
        preview,
        status: { type: 'idle' },
        createdAt: createdMs,
        updatedAt: updatedMs,
        tokenUsage: null,
        contextUsage: null,
      },
      metadata: {
        cwd,
        origin_cwd: null,
        active_model: null,
        agent_name: null,
        approval_policy: null,
        reasoning_effort: null,
        completion_catalogue: null,
        root_session_id: sessionId,
        parent_session_id: null,
        subagent_spawn_key: null,
        subagent_template_digest: null,
        subagent_policy_ceiling_digest: null,
        external_import: null,
        hook_bindings: [],
      },
      identity: {
        kind: 'root',
        session_id: sessionId,
        root_session_id: sessionId,
        parent_session_id: null,
        depth: 0,
      },
      import_provenance: null,
    },
  };
  writeCanonicalFile(path.join(sessionDir, 'listing-summary.json'), listingDoc);
  fs.writeFileSync(path.join(sessionDir, 'client-event-id-ceiling.json'), '{"ceiling": 0}\n', {
    encoding: 'utf-8',
    flag: 'wx',
  });
  fs.writeFileSync(
    path.join(sessionDir, 'scheduled-loops.json'),
    JSON.stringify({ format: 'vibe.scheduled-loops/v1', loops: [] }, null, 2),
    { encoding: 'utf-8', flag: 'wx' },
  );

  return { id: sessionId, path: sessionDir };
}
