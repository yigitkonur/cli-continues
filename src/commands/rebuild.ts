import * as clack from '@clack/prompts';
import chalk from 'chalk';
import { rebuildIndex } from '../utils/index.js';
import { countBySource } from './discovery.js';

/**
 * Rebuild the session index cache
 */
export async function rebuildCommand(context: { isTTY: boolean }): Promise<void> {
  const spinner = context.isTTY ? clack.spinner() : null;

  try {
    if (spinner) {
      spinner.start('Rebuilding session index...');
    }

    const { sessions, cached, missed } = await rebuildIndex();
    const complete = cached && missed.length === 0;
    const summary = complete
      ? `Index rebuilt with ${sessions.length} sessions`
      : `Scanned ${sessions.length} sessions, but the cache rebuild was incomplete.`;
    if (!complete) process.exitCode = 1;
    if (spinner) spinner.stop(summary);
    else if (complete) console.log(summary);
    else console.error(chalk.red(summary));

    for (const [source, count] of countBySource(sessions)) {
      console.log(chalk.gray(`  ${source}: ${count} sessions`));
    }
  } catch (error) {
    if (spinner) {
      spinner.stop('Failed to rebuild index');
    }
    console.error(chalk.red('Error:'), (error as Error).message);
    process.exitCode = 1;
  }
}
