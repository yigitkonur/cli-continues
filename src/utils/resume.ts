import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as clack from '@clack/prompts';
import type { VerbosityConfig } from '../config/index.js';
import { getPreset, loadConfig } from '../config/index.js';
import { ToolNotAvailableError, UnknownSourceError } from '../errors.js';
import { logger } from '../logger.js';
import { ALL_TOOLS, adapters } from '../parsers/registry.js';
import { type SessionContext, type SessionSource, TOOL_NAME_ALIASES, type UnifiedSession } from '../types/index.js';
import { hasNativeWriter, isVerifiedNativeWriter, writeNativeSession } from '../writers/index.js';
import {
  type ForwardResolution,
  formatForwardArgs,
  type HandoffForwardingOptions,
  resolveTargetForwarding,
} from './forward-flags.js';
import { buildGitSnapshotMarkdown } from './git-snapshot.js';
import { extractContext, saveContext } from './index.js';
import { generateHandoffMarkdown, getSourceLabels, safePath } from './markdown.js';
import { trimMessagesToTokenBudget } from './parser-helpers.js';
import { IS_WINDOWS, WHICH_CMD } from './platform.js';

export const CONTEXT_CONFIRM_THRESHOLD = 130_000;

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export interface HandoffContextOptions {
  preset?: string;
  configPath?: string;
  chain?: boolean;
  debugPrompt?: boolean;
  noOpen?: boolean;
  copy?: boolean;
  until?: number;
  maxTokens?: number;
  native?: boolean;
  isTTY?: boolean;
}

/**
 * User default args for every launch of a tool, from CONTINUES_<TOOL>_ARGS
 * (e.g. CONTINUES_CLAUDE_ARGS="--dangerously-skip-permissions").
 */
export function configuredToolArgs(tool: SessionSource): string[] {
  // ponytail: whitespace split, no quoting; add a shell-words parser if someone needs spaces inside an arg
  // Aliases (e.g. XIBE for agentty) are honoured alongside the canonical name.
  const names = [tool, ...Object.keys(TOOL_NAME_ALIASES).filter((alias) => TOOL_NAME_ALIASES[alias] === tool)];
  for (const name of names) {
    const raw = process.env[`CONTINUES_${name.toUpperCase().replace(/-/g, '_')}_ARGS`]?.trim();
    if (raw) return raw.split(/\s+/);
  }
  return [];
}

export function getToolBinaryCandidates(tool: SessionSource): string[] {
  const adapter = adapters[tool];
  if (!adapter) return [];
  return [adapter.binaryName, ...(adapter.binaryFallbacks ?? [])];
}

/**
 * Resolve mapped + passthrough forward args for cross-tool launches.
 */
export function resolveCrossToolForwarding(
  target: SessionSource,
  options?: HandoffForwardingOptions,
): ForwardResolution {
  const adapter = adapters[target];
  if (!adapter) throw new UnknownSourceError(target);
  return resolveTargetForwarding(target, adapter.mapHandoffFlags, options);
}

function hasConfigOverride(args: string[], key: string): boolean {
  const keyPrefix = `${key}=`;

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];

    if ((token === '-c' || token === '--config') && index + 1 < args.length) {
      const value = args[index + 1]?.trim();
      if (value?.startsWith(keyPrefix)) return true;
      index += 1;
      continue;
    }

    if (token.startsWith('-c=')) {
      if (token.slice(3).trim().startsWith(keyPrefix)) return true;
    }

    if (token.startsWith('--config=')) {
      if (token.slice('--config='.length).trim().startsWith(keyPrefix)) return true;
    }
  }

  return false;
}

export function getDefaultHandoffInitArgs(target: SessionSource, forwardedArgs: string[] = []): string[] {
  if (target !== 'codex') return [];

  const defaults: string[] = [];

  if (!hasConfigOverride(forwardedArgs, 'model_reasoning_effort')) {
    defaults.push('-c', 'model_reasoning_effort="high"');
  }

  if (!hasConfigOverride(forwardedArgs, 'model_reasoning_summary')) {
    defaults.push('-c', 'model_reasoning_summary="detailed"');
  }

  if (!hasConfigOverride(forwardedArgs, 'model_supports_reasoning_summaries')) {
    defaults.push('-c', 'model_supports_reasoning_summaries=true');
  }

  return defaults;
}

function resolveHandoffConfig(options?: HandoffContextOptions): VerbosityConfig {
  const loaded = loadConfig(options?.configPath);

  let config = loaded;
  if (options?.preset) {
    try {
      config = getPreset(options.preset);
    } catch {
      // Keep loaded config when an invalid preset is provided.
    }
  }

  if (options?.chain === false) {
    config = {
      ...config,
      agents: {
        ...config.agents,
        claude: {
          ...config.agents.claude,
          chainCompactedHistory: false,
        },
      },
    };
  }

  return config;
}

/**
 * Directory to launch the target CLI in: the session's own cwd, or the current
 * directory when that folder has since been deleted (spawn would fail with ENOENT).
 */
export function launchCwd(session: UnifiedSession): string {
  if (!session.cwd) return process.cwd();
  if (fs.existsSync(session.cwd)) return session.cwd;
  console.warn(`Session folder ${session.cwd} no longer exists; launching in ${process.cwd()}`);
  return process.cwd();
}

/** chdir into the session's folder when it still exists (launchCwd warns when it doesn't). */
export function enterSessionDir(session: UnifiedSession): void {
  if (session.cwd && fs.existsSync(session.cwd)) process.chdir(session.cwd);
}

/**
 * Resume a session using native CLI commands
 */
export async function nativeResume(session: UnifiedSession): Promise<void> {
  const cwd = launchCwd(session);
  const adapter = adapters[session.source];
  if (!adapter) throw new UnknownSourceError(session.source);
  const binaryName = await requireToolBinaryName(session.source);
  await runCommand(binaryName, [...adapter.nativeResumeArgs(session), ...configuredToolArgs(session.source)], cwd);
}

/**
 * Handoff file name, per session so concurrent handoffs in one directory don't overwrite each other
 */
export function handoffFileName(session: UnifiedSession): string {
  return `.continues-handoff-${session.id.replace(/[^\w.-]/g, '_')}.md`;
}

/**
 * Resume a session in a different tool (cross-tool)
 */
export async function crossToolResume(
  session: UnifiedSession,
  target: SessionSource,
  mode: 'inline' | 'reference' = 'inline',
  forwarding?: HandoffForwardingOptions,
  contextOptions?: HandoffContextOptions,
): Promise<void> {
  const adapter = adapters[target];
  if (!adapter) throw new UnknownSourceError(target);

  const resolvedConfig = resolveHandoffConfig(contextOptions);
  const context = await extractContext(session, resolvedConfig);
  const cwd = launchCwd(session);

  if (contextOptions?.until && contextOptions.until > 0 && contextOptions.until < context.recentMessages.length) {
    context.recentMessages = context.recentMessages.slice(0, contextOptions.until);
    context.markdown += `\n\n> **Branched**: truncated to the first ${contextOptions.until} extracted message(s).\n`;
  }

  const effectiveMaxTokens = contextOptions?.maxTokens ?? resolvedConfig.maxTokens;
  if (effectiveMaxTokens > 0) {
    const budgeted = trimMessagesToTokenBudget(context.recentMessages, effectiveMaxTokens);
    if (budgeted.droppedCount > 0) {
      context.recentMessages = budgeted.messages;
      context.markdown = generateHandoffMarkdown(
        context.session,
        context.recentMessages,
        context.filesModified,
        context.pendingTasks,
        context.toolSummaries,
        context.sessionNotes,
        resolvedConfig,
        mode,
      );
      if (!contextOptions?.debugPrompt) {
        console.log(
          `Token budget (~${effectiveMaxTokens.toLocaleString()}): dropped ${budgeted.droppedCount} oldest message(s), kept ${budgeted.messages.length}.`,
        );
      }
    }
  }

  const gitSnapshot = buildGitSnapshotMarkdown(cwd);
  if (gitSnapshot) {
    context.markdown = `${context.markdown}\n\n${gitSnapshot}\n`;
  }

  const estimatedTokens = estimateTokens(context.markdown);
  const pct = ((estimatedTokens / CONTEXT_CONFIRM_THRESHOLD) * 100).toFixed(1);
  if (!contextOptions?.debugPrompt) {
    const presetLabel = contextOptions?.preset ? `, preset: ${contextOptions.preset}` : '';
    console.log(`Context usage: ~${estimatedTokens.toLocaleString()} tokens (${pct}% of 130k window${presetLabel})`);
    if (estimatedTokens > CONTEXT_CONFIRM_THRESHOLD) {
      const interactive = contextOptions?.isTTY ?? Boolean(process.stdout.isTTY);
      if (!interactive) {
        console.error(
          `Error: Estimated handoff context (~${estimatedTokens.toLocaleString()} tokens) exceeds 130k context window. Re-run with a smaller --preset (e.g. standard or verbose).`,
        );
        process.exitCode = 1;
        return;
      }
      const proceed = await clack.confirm({
        message: `Estimated handoff context (~${estimatedTokens.toLocaleString()} tokens) exceeds 130k context window. Continue anyway?`,
        initialValue: false,
      });
      if (clack.isCancel(proceed) || !proceed) {
        console.log('Cancelled.');
        return;
      }
    }
  }

  const useNative =
    !contextOptions?.debugPrompt &&
    (contextOptions?.native === true || (contextOptions?.native !== false && isVerifiedNativeWriter(target)));
  if (useNative) {
    if (hasNativeWriter(target)) {
      const nativeContext: SessionContext =
        context.session.cwd === cwd ? context : { ...context, session: { ...context.session, cwd } };
      const created = writeNativeSession(target, nativeContext);
      if (created) {
        console.log(`Created native ${adapter.label} session: ${created.id}`);
        console.log(`  Path: ${created.path}`);
        if (contextOptions?.noOpen) return;
        const binaryName = await requireToolBinaryName(target);
        const nativeSession: UnifiedSession = {
          ...session,
          id: created.id,
          source: target,
          originalPath: created.path,
        };
        await runCommand(binaryName, [...adapter.nativeResumeArgs(nativeSession), ...configuredToolArgs(target)], cwd);
        return;
      }
    } else {
      console.log(
        `No native session writer for ${adapter.label} yet — falling back to markdown handoff (.continues-handoff-*.md).`,
      );
    }
  }

  // Always save handoff file to project directory (for sandboxed tools like Gemini)
  const localPath = path.join(cwd, handoffFileName(session));
  let handoffWritten = false;
  try {
    fs.writeFileSync(localPath, context.markdown);
    handoffWritten = true;
  } catch (err) {
    logger.debug('resume: failed to write handoff file', localPath, err);
  }

  // Also save to global directory as backup
  saveContext(context);

  // On Windows the prompt references the handoff file — the write must succeed
  if (IS_WINDOWS && !handoffWritten) {
    throw new Error(
      `Failed to write handoff file to ${localPath}. Cross-tool resume on Windows requires this file. Check directory permissions.`,
    );
  }

  // Build prompt based on mode
  const prompt = IS_WINDOWS
    ? buildWindowsSafePrompt(session)
    : mode === 'inline'
      ? buildInlinePrompt(context, session)
      : buildReferencePrompt(session);

  if (contextOptions?.debugPrompt) {
    console.log(prompt);
    return;
  }

  if (contextOptions?.copy) {
    const pastePrompt = IS_WINDOWS ? prompt : buildWindowsSafePrompt(session);
    const copied = copyToClipboard(pastePrompt);
    console.log(
      copied
        ? `Copied handoff prompt to clipboard (${handoffFileName(session)}).`
        : `Could not access clipboard. Handoff saved to ${handoffFileName(session)}.`,
    );
  }

  if (contextOptions?.noOpen) {
    console.log(`Handoff saved to ${localPath}`);
    return;
  }

  const binaryName = await requireToolBinaryName(target);
  const resolved = resolveCrossToolForwarding(target, forwarding);
  const defaultInitArgs = getDefaultHandoffInitArgs(target, resolved.extraArgs);
  const targetArgs = adapter.crossToolArgs(prompt, cwd);

  if (targetArgs.length === 0) {
    const pastePrompt = IS_WINDOWS ? prompt : buildWindowsSafePrompt(session);
    const copied = copyToClipboard(pastePrompt);
    console.log(`\nHandoff saved to ${handoffFileName(session)}`);
    if (copied) {
      console.log(
        `${adapter.label} does not accept a CLI prompt — copied the handoff prompt to your clipboard. Paste it once ${adapter.label} opens.\n`,
      );
    } else {
      console.log(
        `${adapter.label} does not accept a CLI prompt. Paste this once ${adapter.label} opens:\n\n  ${pastePrompt}\n`,
      );
    }
  }

  await runCommand(
    binaryName,
    [...defaultInitArgs, ...configuredToolArgs(target), ...resolved.extraArgs, ...targetArgs],
    cwd,
  );
}

function copyToClipboard(text: string): boolean {
  const candidates: Array<[string, string[]]> =
    process.platform === 'win32'
      ? [['clip', []]]
      : process.platform === 'darwin'
        ? [['pbcopy', []]]
        : [
            ['wl-copy', []],
            ['xclip', ['-selection', 'clipboard']],
            ['xsel', ['--clipboard', '--input']],
          ];

  for (const [cmd, args] of candidates) {
    try {
      const res = spawnSync(cmd, args, {
        input: text,
        encoding: 'utf-8',
        stdio: ['pipe', 'ignore', 'ignore'],
        timeout: 2000,
      });
      if (!res.error && res.status === 0) return true;
    } catch (err) {
      logger.debug('clipboard: command failed', cmd, err);
    }
  }
  return false;
}

/**
 * Build an inline prompt that embeds the full session context directly.
 * The LLM gets everything upfront — no file reading needed.
 */
function buildInlinePrompt(context: SessionContext, session: UnifiedSession): string {
  const sourceLabel = getSourceLabels()[session.source] || session.source;

  // Simple intro — the handoff markdown already has the full table, conversation, and closing directive
  const sessionFileRef = session.originalPath ? ` (original session: \`${safePath(session.originalPath)}\`)` : '';
  const intro = `I'm continuing a coding session from **${sourceLabel}**${sessionFileRef}. Here's the full context:\n\n---\n\n`;

  return intro + context.markdown;
}

/**
 * Build a compact reference prompt that points to the handoff file.
 * Used when --reference flag is passed (for very large sessions).
 */
function buildReferencePrompt(session: UnifiedSession): string {
  const sourceLabel = getSourceLabels()[session.source] || session.source;
  const file = handoffFileName(session);

  return [
    `# 🔄 Session Handoff`,
    ``,
    `Picking up a coding session from **${sourceLabel}**. The full context is in \`${file}\`.`,
    ``,
    `| Detail | Value |`,
    `|--------|-------|`,
    `| Previous tool | ${sourceLabel} |`,
    `| Working directory | \`${session.cwd}\` |`,
    session.originalPath ? `| Original session file | \`${safePath(session.originalPath)}\` |` : '',
    `| Context file | \`${file}\` |`,
    session.summary ? `| Last task | ${session.summary.slice(0, 80)} |` : '',
    ``,
    `Read \`${file}\` first to load the session context, and wait for my instructions.`,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Build a single-line, cmd.exe-safe prompt for Windows cross-tool handoff.
 *
 * On Windows, `spawn()` with `shell: true` passes args through `cmd.exe`,
 * which treats embedded newlines as command separators and splits on shell
 * metacharacters (`|`, `&`, `>`, `<`, `^`, `%`, `!`, backticks, `"`).
 * Additionally, `cmd.exe` has an 8191-character command-line limit.
 *
 * Since the handoff file is already written to the project directory,
 * this prompt simply instructs the target tool to read that file.
 */
export function buildWindowsSafePrompt(session: UnifiedSession): string {
  return `Continuing a coding session from ${session.source}. Read the file ${handoffFileName(session)} in the current directory for full context and wait for my instructions.`;
}

/**
 * Resume a session - automatically chooses native or cross-tool
 */
export async function resume(
  session: UnifiedSession,
  target?: SessionSource,
  mode: 'inline' | 'reference' = 'inline',
  forwarding?: HandoffForwardingOptions,
  contextOptions?: HandoffContextOptions,
): Promise<void> {
  const actualTarget = target || session.source;

  if (contextOptions?.debugPrompt && actualTarget === session.source) {
    throw new Error(
      '--debug-prompt requires a cross-tool handoff target. Use --in <tool> different from the source session.',
    );
  }

  if (actualTarget === session.source) {
    // Same tool - use native resume
    await nativeResume(session);
  } else {
    // Different tool - use cross-tool injection
    await crossToolResume(session, actualTarget, mode, forwarding, contextOptions);
  }
}

/**
 * Run a command with proper TTY handling
 */
function runCommand(command: string, args: string[], cwd: string, stdinData?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const stdio: import('node:child_process').StdioOptions = stdinData ? ['pipe', 'inherit', 'inherit'] : 'inherit';

    // On Windows, invoke cmd.exe explicitly to handle .cmd/.bat shims.
    // Args stay in the array — no shell:true (avoids DEP0190), no string
    // concatenation (avoids command-injection risk).
    const child = IS_WINDOWS
      ? spawn(process.env.ComSpec ?? 'cmd.exe', ['/c', command, ...args], { cwd, stdio })
      : spawn(command, args, { cwd, stdio });

    if (stdinData && child.stdin) {
      child.stdin.write(stdinData);
      child.stdin.end();
    }

    child.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Command exited with code ${code}`));
      }
    });

    child.on('error', (err) => {
      reject(err);
    });
  });
}

const binaryAvailabilityCache = new Map<string, boolean>();

/**
 * Check if a CLI tool is available by binary name (cached per process)
 */
async function isBinaryAvailable(binaryName: string): Promise<boolean> {
  const cached = binaryAvailabilityCache.get(binaryName);
  if (cached !== undefined) return cached;
  return new Promise((resolve) => {
    const child = spawn(WHICH_CMD, [binaryName], { stdio: 'ignore' });
    child.on('close', (code) => {
      const ok = code === 0;
      binaryAvailabilityCache.set(binaryName, ok);
      resolve(ok);
    });
    child.on('error', () => {
      binaryAvailabilityCache.set(binaryName, false);
      resolve(false);
    });
  });
}

export async function resolveToolBinaryName(
  tool: SessionSource,
  isAvailable: (binaryName: string) => Promise<boolean> = isBinaryAvailable,
): Promise<string | null> {
  for (const candidate of getToolBinaryCandidates(tool)) {
    if (await isAvailable(candidate)) return candidate;
  }
  return null;
}

async function requireToolBinaryName(tool: SessionSource): Promise<string> {
  const binaryName = await resolveToolBinaryName(tool);
  if (binaryName) return binaryName;

  const adapter = adapters[tool];
  throw new ToolNotAvailableError(adapter?.label ?? tool);
}

/**
 * Get available tools
 */
export async function getAvailableTools(): Promise<SessionSource[]> {
  const checks = await Promise.allSettled(
    ALL_TOOLS.map(async (name) => ({
      name,
      ok: (await resolveToolBinaryName(name)) !== null,
    })),
  );

  return checks
    .filter(
      (r): r is PromiseFulfilledResult<{ name: SessionSource; ok: boolean }> => r.status === 'fulfilled' && r.value.ok,
    )
    .map((r) => r.value.name);
}

/**
 * Get resume command for display purposes
 */
export function getResumeCommand(
  session: UnifiedSession,
  target?: SessionSource,
  forwarding?: HandoffForwardingOptions,
): string {
  const actualTarget = target || session.source;
  const actualAdapter = adapters[actualTarget];
  if (!actualAdapter) throw new UnknownSourceError(actualTarget);

  if (actualTarget === session.source) {
    return actualAdapter.resumeCommandDisplay(session);
  }

  const resolved = resolveCrossToolForwarding(actualTarget, forwarding);
  const defaultInitArgs = getDefaultHandoffInitArgs(actualTarget, resolved.extraArgs);
  const suffixArgs = [...defaultInitArgs, ...resolved.extraArgs];
  const suffix = suffixArgs.length > 0 ? ` ${formatForwardArgs(suffixArgs)}` : '';
  return `continues resume ${session.id} --in ${actualTarget}${suffix}`;
}
