import * as clack from '@clack/prompts';
import chalk from 'chalk';
import ora from 'ora';
import { getPreset, type PresetName } from '../config/index.js';
import { formatSessionColored } from '../display/format.js';
import { isSessionSource, resolveToolNameAlias, type SessionSource, TOOL_NAMES } from '../types/index.js';
import type { HandoffForwardingOptions } from '../utils/forward-flags.js';
import { findSession, formatSession, getAllSessions } from '../utils/index.js';
import { parseTokenBudget } from '../utils/parser-helpers.js';
import { enterSessionDir, getResumeCommand, resolveCrossToolForwarding, resume } from '../utils/resume.js';
import { selectTargetTool, showForwardingWarnings } from './_shared.js';

const VALID_PRESETS: readonly PresetName[] = ['minimal', 'standard', 'verbose', 'full'];

const PRESET_GUIDE: Record<PresetName, { typical: string; bestFor: string }> = {
  minimal: { typical: '~1k-2k tokens', bestFor: 'Quick skim / tight context' },
  standard: { typical: '~3k-8k tokens', bestFor: 'Balanced daily handoffs' },
  verbose: { typical: '~10k-25k tokens', bestFor: 'Complex debugging / richer tool output' },
  full: { typical: 'entire chat', bestFor: 'Full history / audits (confirms if >130k)' },
};

export function printPresetTable(): void {
  console.log('\nAvailable presets:\n');
  console.log(
    '| Preset   | Messages | Max Chars/Msg | Typical Size        | Best For                                |',
  );
  console.log(
    '| :------- | :------: | :-----------: | :------------------ | :-------------------------------------- |',
  );
  for (const name of VALID_PRESETS) {
    const cfg = getPreset(name);
    const guide = PRESET_GUIDE[name];
    const msgLabel = cfg.recentMessages === 0 ? 'all' : String(cfg.recentMessages);
    const charsLabel = cfg.maxMessageChars === 0 ? 'unlimited' : cfg.maxMessageChars.toLocaleString();
    console.log(
      `| ${name.padEnd(8)} | ${msgLabel.padStart(8)} | ${charsLabel.padStart(13)} | ${guide.typical.padEnd(19)} | ${guide.bestFor.padEnd(39)} |`,
    );
  }
  console.log('\nExample: continues resume <id> --in <tool> --preset standard\n');
}

/**
 * Resume a specific session by ID
 */
export async function resumeCommand(
  sessionId: string,
  options: {
    in?: string;
    reference?: boolean;
    tui?: boolean;
    noTui?: boolean;
    preset?: string;
    configPath?: string;
    chain?: boolean;
    debugPrompt?: boolean;
    open?: boolean;
    noOpen?: boolean;
    copy?: boolean;
    until?: string;
    maxTokens?: string;
    native?: boolean;
  },
  context: { isTTY: boolean },
  forwarding?: HandoffForwardingOptions,
): Promise<void> {
  try {
    const noTui = options.tui === false || options.noTui === true;
    const spinner = context.isTTY && !noTui ? ora('Finding session...').start() : null;
    const session = await findSession(sessionId);
    if (spinner) spinner.stop();

    if (!session) {
      // Try to find similar sessions
      const allSessions = await getAllSessions();
      const similar = allSessions
        .filter(
          (s) =>
            s.id.toLowerCase().includes(sessionId.toLowerCase()) ||
            s.summary?.toLowerCase().includes(sessionId.toLowerCase()),
        )
        .slice(0, 3);

      console.error(chalk.red(`Session not found: ${sessionId}`));

      if (similar.length > 0) {
        console.log(chalk.yellow('\nDid you mean one of these?'));
        for (const s of similar) {
          console.log(`  ${formatSessionColored(s)}`);
        }
      }

      process.exitCode = 1;
      return;
    }

    const resolvedIn = options.in ? resolveToolNameAlias(options.in) : options.in;
    if (resolvedIn && !isSessionSource(resolvedIn)) {
      console.error(
        chalk.red('Error:'),
        `Unknown target tool: ${options.in}. Expected one of: ${TOOL_NAMES.join(', ')}.`,
      );
      process.exitCode = 1;
      return;
    }

    const target: SessionSource | undefined = resolvedIn && isSessionSource(resolvedIn) ? resolvedIn : undefined;
    const mode = options.reference ? ('reference' as const) : ('inline' as const);
    let until: number | undefined;
    if (options.until !== undefined) {
      if (!/^\d+$/.test(options.until) || Number.parseInt(options.until, 10) < 1) {
        console.error(chalk.red('Error:'), `--until must be a positive integer, got "${options.until}".`);
        process.exitCode = 1;
        return;
      }
      until = Number.parseInt(options.until, 10);
    }

    let maxTokens: number | undefined;
    if (options.maxTokens !== undefined) {
      const parsed = parseTokenBudget(options.maxTokens);
      if (parsed === null) {
        console.error(
          chalk.red('Error:'),
          `--max-tokens must be a positive number (e.g. 80000, 80k, 1.5m), got "${options.maxTokens}".`,
        );
        process.exitCode = 1;
        return;
      }
      maxTokens = parsed;
    }

    const contextOptions = {
      preset: options.preset,
      configPath: options.configPath,
      chain: options.chain,
      debugPrompt: options.debugPrompt,
      noOpen: options.open === false || options.noOpen === true,
      copy: options.copy,
      until,
      maxTokens,
      native: options.native,
      isTTY: context.isTTY && !noTui,
    };

    const requirePresetFor = (candidateTarget: SessionSource | undefined): boolean => {
      if (!candidateTarget || candidateTarget === session.source || options.debugPrompt) return true;
      if (!options.preset) {
        console.error(chalk.red('Error:'), '--preset <name> is required for cross-tool handoff.');
        printPresetTable();
        process.exitCode = 1;
        return false;
      }
      if (!VALID_PRESETS.includes(options.preset as PresetName)) {
        console.error(chalk.red('Error:'), `Invalid preset "${options.preset}".`);
        printPresetTable();
        process.exitCode = 1;
        return false;
      }
      return true;
    };

    if (options.debugPrompt && !target) {
      console.error(chalk.red('Error:'), '--debug-prompt requires --in <cli-tool>.');
      process.exitCode = 1;
      return;
    }

    const forwardingFor = (candidateTarget: SessionSource | undefined): HandoffForwardingOptions | undefined => {
      if (!candidateTarget || candidateTarget === session.source) return undefined;
      return forwarding;
    };

    // In non-interactive mode, just resume directly
    if (!context.isTTY || noTui) {
      if (!requirePresetFor(target)) return;
      const effectiveForwarding = forwardingFor(target);
      if (target && effectiveForwarding) {
        const resolved = resolveCrossToolForwarding(target, effectiveForwarding);
        await showForwardingWarnings(resolved.warnings, context);
      }

      if (!options.debugPrompt) {
        console.log(chalk.gray('Session: ') + formatSession(session));
        console.log(chalk.gray('Command: ') + chalk.cyan(getResumeCommand(session, target, effectiveForwarding)));
        console.log();
      }

      enterSessionDir(session);
      await resume(session, target, mode, effectiveForwarding, contextOptions);
      return;
    }

    // Interactive mode - show details and prompt for target if not specified
    if (context.isTTY && !target) {
      clack.intro(chalk.bold('Resume session'));

      console.log(formatSessionColored(session));
      console.log();

      const selectedTarget = await selectTargetTool(session);
      if (!selectedTarget) return;
      if (!requirePresetFor(selectedTarget)) return;

      const effectiveForwarding = forwardingFor(selectedTarget);
      if (effectiveForwarding) {
        const resolved = resolveCrossToolForwarding(selectedTarget, effectiveForwarding);
        await showForwardingWarnings(resolved.warnings, context);
      }

      if (!options.debugPrompt) {
        clack.log.step(`Handing off to ${selectedTarget}...`);
        clack.outro(`Launching ${selectedTarget}`);
      }

      enterSessionDir(session);
      await resume(session, selectedTarget, mode, effectiveForwarding, contextOptions);
    } else {
      if (!requirePresetFor(target)) return;
      // Target specified, just resume
      const effectiveForwarding = forwardingFor(target);
      if (target && effectiveForwarding) {
        const resolved = resolveCrossToolForwarding(target, effectiveForwarding);
        await showForwardingWarnings(resolved.warnings, context);
      }

      if (!options.debugPrompt) {
        console.log(chalk.gray('Session: ') + formatSession(session));
        console.log(chalk.gray('Command: ') + chalk.cyan(getResumeCommand(session, target, effectiveForwarding)));
        console.log();
      }

      enterSessionDir(session);
      await resume(session, target, mode, effectiveForwarding, contextOptions);
    }
  } catch (error) {
    if (clack.isCancel(error)) {
      clack.cancel('Cancelled');
      return;
    }
    console.error(chalk.red('Error:'), (error as Error).message);
    process.exitCode = 1;
  }
}
