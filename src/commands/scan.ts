import * as clack from '@clack/prompts';
import chalk from 'chalk';
import ora from 'ora';
import { sourceColors } from '../display/format.js';
import { countBySource, loadSessions } from './discovery.js';

/**
 * Scan command - show session discovery stats
 */
export async function scanCommand(options: { rebuild?: boolean }, context: { isTTY: boolean }): Promise<void> {
  try {
    const sessions = await loadSessions(
      undefined,
      options.rebuild,
      context.isTTY ? ora('Scanning session directories...') : undefined,
    );

    if (context.isTTY) {
      clack.intro(chalk.bold('Session Discovery Statistics'));
    }

    console.log();
    console.log(chalk.bold(`Total sessions: ${sessions.length}`));
    console.log();

    for (const [source, count] of countBySource(sessions)) {
      const colorFn = sourceColors[source] || chalk.white;
      const bar = '\u2588'.repeat(Math.min(50, Math.floor(count / 10)));
      console.log(`${colorFn(source.padEnd(8))}: ${count.toString().padStart(4)} ${chalk.gray(bar)}`);
    }

    if (context.isTTY) {
      console.log();
      clack.outro(chalk.gray('Run "continues" to pick a session'));
    }
  } catch (error) {
    console.error(chalk.red('Error:'), (error as Error).message);
    process.exitCode = 1;
  }
}
