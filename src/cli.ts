#!/usr/bin/env node

// Suppress experimental warnings (node:sqlite)
process.removeAllListeners('warning');
process.on('warning', (warning) => {
  if (warning.name !== 'ExperimentalWarning') {
    console.warn(warning);
  }
});

import { createRequire } from 'node:module';
import * as clack from '@clack/prompts';
import { Command, InvalidArgumentError, Option } from 'commander';
import { getExtraCommandArgs } from './commands/_shared.js';
import { doctorCommand } from './commands/doctor.js';
import { dumpCommand } from './commands/dump.js';
import { inspectSession } from './commands/inspect.js';
import { listCommand } from './commands/list.js';
import { interactivePick } from './commands/pick.js';
import { resumeBySource } from './commands/quick-resume.js';
import { rebuildCommand } from './commands/rebuild.js';
import { resumeCommand } from './commands/resume-cmd.js';
import { scanCommand } from './commands/scan.js';
import { uninstallCommand } from './commands/uninstall.js';
import { updateCommand } from './commands/update.js';
import { logger, setLogLevel } from './logger.js';
import { ALL_TOOLS, adapters, SOURCE_HELP } from './parsers/registry.js';
import { TOOL_NAME_ALIASES } from './types/index.js';
import { maybeScheduleAutoUpdate } from './utils/auto-update.js';

function splitTailArgs(args: string[]): { commandArgs: string[]; tailArgs: string[] } {
  const separator = args.indexOf('--');
  if (separator < 0) return { commandArgs: args, tailArgs: [] };
  return {
    commandArgs: args.slice(0, separator),
    tailArgs: args.slice(separator + 1),
  };
}

const rawUserArgs = process.argv.slice(2);
const { commandArgs, tailArgs } = splitTailArgs(rawUserArgs);

const program = new Command();
declare const __CONTINUES_VERSION__: string | undefined;

function resolveVersion(): string {
  if (typeof __CONTINUES_VERSION__ === 'string' && __CONTINUES_VERSION__.length > 0) {
    return __CONTINUES_VERSION__;
  }
  try {
    const _require = createRequire(import.meta.url);
    return (_require('../package.json') as { version: string }).version;
  } catch (err) {
    logger.debug('cli: failed to load package.json version', err);
    return '0.0.0';
  }
}

const VERSION = resolveVersion();

// Detect TTY for interactive mode
const isTTY = !!process.stdout.isTTY;
const supportsColor = !process.env.NO_COLOR && isTTY;
const cliContext = { isTTY, supportsColor, version: VERSION };

// Signal handling for graceful exits
let isExiting = false;

process.on('SIGINT', () => {
  if (!isExiting) {
    isExiting = true;
    if (isTTY) {
      clack.cancel('Cancelled by user');
    } else {
      console.log('\nCancelled.');
    }
    if (process.exitCode == null) {
      process.exitCode = 130;
    }
  }
});

process.on('SIGTERM', () => {
  if (!isExiting) {
    isExiting = true;
    process.exitCode = 0;
  }
});

function parsePositiveInt(value: string): number {
  if (!/^\d+$/.test(value)) {
    throw new InvalidArgumentError(`Expected a positive integer, got "${value}".`);
  }
  const parsed = Number.parseInt(value, 10);
  if (parsed < 1) {
    throw new InvalidArgumentError(`Expected a positive integer (>= 1), got "${value}".`);
  }
  return parsed;
}

/**
 * Configure CLI program
 */
program
  .name('continues')
  .description(
    `Never lose context. Resume any AI coding session across ${ALL_TOOLS.map((t) => adapters[t].label).join(', ')}.`,
  )
  .version(VERSION, '-v, --version', 'Output the version number')
  .option('--verbose', 'Show info-level logs')
  .option('--debug', 'Show debug-level logs')
  .option('--config <path>', 'Path to .continues.yml config file')
  .option('--preset <name>', 'Verbosity preset (required for cross-tool handoff): minimal, standard, verbose, full')
  .option('--no-chain', 'Disable compacted-session chaining in handoff extraction')
  .helpOption('-h, --help', 'Display help for command')
  .showSuggestionAfterError(true)
  .hook('preAction', () => {
    const opts = program.opts();
    if (opts.debug) setLogLevel('debug');
    else if (opts.verbose) setLogLevel('info');
  })
  .addHelpText(
    'after',
    `
Quick start:
  $ continues
  $ continues --preset full
  $ continues claude 1

Core workflows:
  $ continues list
  $ continues list --source claude --limit 25
  $ continues list --jsonl | jq '.source'
  $ continues resume abc123
  $ continues resume abc123 --in gemini --preset standard
  $ continues scan --rebuild

Inspect & export:
  $ continues inspect abc123 --preset full
  $ continues inspect abc123 --preset verbose --write-md handoff.md
  $ continues dump all ./out --preset verbose
  $ continues dump claude ./out --json --limit 50

Preset guide (required for cross-tool handoff; confirms if >130k tokens):
  minimal  -> 3 msgs, 200 chars/msg    (~1k-2k tokens, shortest / tight context)
  standard -> 10 msgs, 500 chars/msg   (~3k-8k tokens, balanced daily handoffs)
  verbose  -> 20 msgs, 2,000 chars/msg (~10k-25k tokens, complex debugging)
  full     -> all msgs, unlimited chars (entire chat; confirms if >130k tokens)

Power tips:
  - Use --all to bypass current-directory filtering in pick mode
  - Forward raw args to target tools after -- (example: continues claude 1 -- --help)
  - Combine --config .continues.yml with --preset for project defaults + per-run overrides

Aliases:
  cont    -> continues
  ls      -> list
  r       -> resume
  upgrade -> update
`,
  );

// Default command - Interactive TUI
program.option('-a, --all', 'Show all sessions globally (skip directory filtering)').action(async (options) => {
  const globalOptions = program.opts();
  await interactivePick(
    {
      all: options.all,
      forwardArgs: tailArgs,
      preset: globalOptions.preset as string | undefined,
      configPath: globalOptions.config as string | undefined,
      chain: globalOptions.chain as boolean | undefined,
    },
    cliContext,
  );
});

// Pick command (explicit TUI)
program
  .command('pick')
  .description('Interactive session picker (TUI mode)')
  .option('-s, --source <source>', SOURCE_HELP)
  .option('-a, --all', 'Show all sessions globally (skip directory filtering)')
  .option('--no-tui', 'Disable TUI, use plain text')
  .option('--rebuild', 'Force rebuild session index')
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .action(async (options, command: Command) => {
    const rawForwardArgs = getExtraCommandArgs(command, 0);
    const globalOptions = program.opts();
    await interactivePick(
      {
        ...options,
        forwardArgs: [...rawForwardArgs, ...tailArgs],
        preset: globalOptions.preset as string | undefined,
        configPath: globalOptions.config as string | undefined,
        chain: globalOptions.chain as boolean | undefined,
      },
      cliContext,
    );
  });

// List sessions command
program
  .command('list')
  .alias('ls')
  .description('List sessions in table format (current directory by default; use --all for global)')
  .option('-s, --source <source>', SOURCE_HELP)
  .option('-a, --all', 'Show all sessions globally (skip directory filtering)')
  .option('-q, --query <text>', 'Filter sessions by keyword (id, summary, path, repo, branch, model)')
  .option('-n, --limit <number>', 'Limit number of sessions', '50')
  .option('--json', 'Output as JSON array')
  .option('--jsonl', 'Output as JSONL')
  .option('--rebuild', 'Force rebuild session index')
  .action(async (options) => {
    const globalOptions = program.opts();
    await listCommand({ ...options, all: Boolean(options.all || globalOptions.all) }, cliContext);
  });

// Resume a specific session
program
  .command('resume <session-id>')
  .alias('r')
  .description('Resume a session by ID or short ID')
  .option('-i, --in <cli-tool>', `Target CLI tool (${ALL_TOOLS.join(', ')})`)
  .option('--reference', 'Use file reference instead of inline context (for very large sessions)')
  .option('--debug-prompt', 'Print the exact handoff prompt instead of launching the target tool')
  .option('--no-open', 'Write the handoff file without launching the target tool')
  .option('--copy', 'Copy the handoff prompt to the clipboard')
  .option('--until <n>', 'Branch/fork by keeping only the first N extracted messages')
  .option('--max-tokens <n>', 'Trim oldest messages to fit within a token budget (e.g. 80000, 80k, 1m)')
  .option('--native', 'Create a brand-new native session in the target tool (default for verified writers)')
  .option('--no-native', 'Force markdown handoff instead of automatic native session creation')
  .option('--no-tui', 'Disable interactive prompts')
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .action(async (sessionId, options, command: Command) => {
    const rawForwardArgs = getExtraCommandArgs(command, 1);
    const globalOptions = program.opts();
    await resumeCommand(
      sessionId,
      {
        ...options,
        preset: globalOptions.preset as string | undefined,
        configPath: globalOptions.config as string | undefined,
        chain: globalOptions.chain as boolean | undefined,
      },
      cliContext,
      { rawArgs: rawForwardArgs, tailArgs },
    );
  });

// Update / upgrade command
program
  .command('update')
  .alias('upgrade')
  .description('Check for updates and upgrade continues')
  .option('--check', 'Only check for updates without installing')
  .addOption(new Option('--background', 'Internal silent background update check').hideHelp())
  .action(async (options) => {
    await updateCommand(options, cliContext);
  });

// Version subcommand
program
  .command('version')
  .description('Output the version number')
  .action(() => {
    console.log(VERSION);
  });

// Uninstall command
program
  .command('uninstall')
  .description('Uninstall continues (or unlink local build)')
  .option('--purge', 'Also remove ~/.continues cache and config directory')
  .action((options) => {
    uninstallCommand(options);
  });

// Doctor command
program
  .command('doctor')
  .description('Check installed CLIs and storage paths for all supported tools')
  .action(async () => {
    await doctorCommand();
  });

// Scan command
program
  .command('scan')
  .description('Show session discovery statistics')
  .option('--rebuild', 'Force rebuild session index')
  .action(async (options) => {
    await scanCommand(options, cliContext);
  });

// Rebuild the session index
program
  .command('rebuild')
  .description('Force rebuild the session index cache')
  .action(async () => {
    await rebuildCommand(cliContext);
  });

// Dump sessions to directory
program
  .command('dump <source|all> <directory>')
  .description('Bulk export sessions to markdown or JSON files')
  .option('--preset <name>', 'Verbosity preset for export detail: minimal, standard, verbose, full', 'standard')
  .option('--json', 'Output as JSON instead of markdown')
  .option('--limit <number>', 'Limit number of sessions')
  .option('--rebuild', 'Force rebuild session index')
  .action(async (sourceOrAll, directory, options) => {
    const globalOptions = program.opts();
    await dumpCommand(
      sourceOrAll,
      directory,
      {
        ...options,
        configPath: globalOptions.config as string | undefined,
        chain: globalOptions.chain as boolean | undefined,
      },
      cliContext,
    );
  });

// Inspect a session — parsing diagnostics
program
  .command('inspect <session-id>')
  .description('Inspect a session and show parsing diagnostics')
  .option('--truncate <n>', 'Compact output truncated to N chars per line', parsePositiveInt)
  .option('--write-md [path]', 'Write markdown output to file')
  .action(async (sessionId: string, opts: { truncate?: number; writeMd?: string | boolean }) => {
    // Inherit --preset from global options (subcommand duplication causes Commander scoping bug)
    const globalOptions = program.opts();
    const globalPreset = globalOptions.preset as string | undefined;
    const globalChain = globalOptions.chain as boolean | undefined;
    await inspectSession(sessionId, {
      ...opts,
      preset: globalPreset,
      chain: globalChain,
      configPath: globalOptions.config as string | undefined,
    });
  });

// Quick resume commands for each tool — generated from the adapter registry
for (const tool of ALL_TOOLS) {
  const adapter = adapters[tool];
  program
    .command(`${tool} [n]`)
    .description(`Resume Nth newest ${adapter.label} session (default: 1)`)
    .action(async (n = '1') => {
      if (!/^\d+$/.test(n) || Number.parseInt(n, 10) < 1) {
        console.error(`Error: expected a positive integer session index (>= 1), got "${n}".`);
        process.exitCode = 1;
        return;
      }
      await resumeBySource(tool, Number.parseInt(n, 10));
    });
}

// Alias quick-resume commands (e.g. `xibe` → agentty adapter)
for (const [alias, canonical] of Object.entries(TOOL_NAME_ALIASES)) {
  const adapter = adapters[canonical];
  program
    .command(`${alias} [n]`)
    .description(`Alias for ${canonical}: resume Nth newest ${adapter.label} session (default: 1)`)
    .action(async (n = '1') => {
      if (!/^\d+$/.test(n) || Number.parseInt(n, 10) < 1) {
        console.error(`Error: expected a positive integer session index (>= 1), got "${n}".`);
        process.exitCode = 1;
        return;
      }
      await resumeBySource(canonical, Number.parseInt(n, 10));
    });
}

// Support both -v and legacy -V for version output at the top level
const parsedArgs = commandArgs[0] === '-V' ? ['-v', ...commandArgs.slice(1)] : commandArgs;

// Schedule non-blocking background auto-update (at most once per 24h, standalone binaries only)
maybeScheduleAutoUpdate(parsedArgs);

// Parse and run
program.parse([process.argv[0], process.argv[1], ...parsedArgs]);
