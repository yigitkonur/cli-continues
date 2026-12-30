/**
 * `continues dump <source|all> <directory>` — bulk export sessions to files.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import chalk from 'chalk';
import ora from 'ora';
import type { VerbosityConfig } from '../config/index.js';
import { resolveConfig } from '../config/index.js';
import { extractContext } from '../utils/index.js';
import { loadSessions } from './discovery.js';
import { sourceName } from './options.js';

/**
 * Dump sessions to files in a directory.
 */
export async function dumpCommand(
  sourceOrAll: string,
  directory: string,
  options: {
    preset?: string;
    json?: boolean;
    limit?: number;
    rebuild?: boolean;
    configPath?: string;
    chain?: boolean;
  },
  context: { isTTY: boolean },
): Promise<void> {
  try {
    const source = sourceOrAll === 'all' ? undefined : sourceName(sourceOrAll);
    const config: VerbosityConfig = resolveConfig(options);
    let sessions = await loadSessions(source, options.rebuild, context.isTTY ? ora('Loading sessions...') : undefined);

    if (sessions.length === 0) {
      console.log(chalk.yellow('No sessions found.'));
      return;
    }

    if (options.limit !== undefined) sessions = sessions.slice(0, options.limit);

    // Create directory (mkdirSync with recursive handles existing dirs)
    const targetDir = path.resolve(directory);
    try {
      fs.mkdirSync(targetDir, { recursive: true });
    } catch (err) {
      console.error(chalk.red(`Failed to create directory: ${targetDir}`));
      console.error((err as Error).message);
      process.exitCode = 1;
      return;
    }

    // Export sessions
    let successCount = 0;
    let errorCount = 0;
    const startTime = Date.now();
    const successBySource: Record<string, number> = {};

    for (let i = 0; i < sessions.length; i++) {
      const session = sessions[i];
      const progress = `${i + 1}/${sessions.length}`;

      if (context.isTTY) {
        process.stdout.write(`\r${chalk.gray(progress)} Exporting: ${session.source}/${session.id.slice(0, 8)}...`);
      }

      const ext = options.json ? 'json' : 'md';
      const filename = `${session.source}_${session.id}.${ext}`;
      const filepath = path.join(targetDir, filename);

      try {
        if (options.json) {
          // JSON export
          const json = JSON.stringify(session, null, 2);
          fs.writeFileSync(filepath, json, 'utf8');
        } else {
          const ctx = await extractContext(session, config);
          fs.writeFileSync(filepath, ctx.markdown, 'utf8');
        }
        successCount++;
        successBySource[session.source] = (successBySource[session.source] || 0) + 1;
      } catch (err) {
        if (!context.isTTY) {
          console.error(chalk.red(`Failed: ${session.id}`), (err as Error).message);
        }
        errorCount++;
      }
    }

    // Clear progress line and print summary
    if (context.isTTY) {
      process.stdout.write('\r' + ' '.repeat(80) + '\r');
    }

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);

    console.log(chalk.green.bold('Dump complete:'));
    console.log(`  Files:     ${successCount} exported`);
    if (errorCount > 0) {
      console.log(`  ${chalk.red(`Errors:     ${errorCount} failed`)}`);
    }
    console.log(`  Directory: ${targetDir}`);
    console.log(`  Time:      ${elapsed}s`);

    // Count by source (only successful exports)
    console.log('\n  By source:');
    for (const [src, count] of Object.entries(successBySource).sort((a, b) => b[1] - a[1])) {
      console.log(`    ${src.padEnd(12)} ${count}`);
    }

    if (errorCount > 0) {
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(chalk.red('Error:'), (error as Error).message);
    process.exitCode = 1;
  }
}
