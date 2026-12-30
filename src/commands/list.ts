import chalk from 'chalk';
import ora from 'ora';
import { formatSessionColored } from '../display/format.js';
import { showNoSessionsHelp } from '../display/help.js';
import type { SessionSource } from '../types/index.js';
import { sessionsToJsonl } from '../utils/index.js';
import { loadSessions } from './discovery.js';

/**
 * List sessions command handler
 */
export async function listCommand(
  options: { source?: SessionSource; limit: number; json?: boolean; jsonl?: boolean; rebuild?: boolean },
  context: { isTTY: boolean },
): Promise<void> {
  try {
    const sessions = await loadSessions(
      options.source,
      options.rebuild,
      context.isTTY && !options.json && !options.jsonl ? ora('Loading sessions...') : undefined,
    );
    const displaySessions = sessions.slice(0, options.limit);

    if (options.json) {
      console.log(JSON.stringify(displaySessions, null, 2));
      return;
    }

    if (options.jsonl) {
      console.log(sessionsToJsonl(displaySessions));
      return;
    }

    if (sessions.length === 0) {
      if (context.isTTY) {
        showNoSessionsHelp();
      } else {
        console.log('No sessions found.');
      }
      return;
    }

    // Print header
    console.log(chalk.gray(`Found ${sessions.length} sessions (showing ${displaySessions.length}):`));
    console.log();

    for (const session of displaySessions) {
      console.log(formatSessionColored(session));
    }
  } catch (error) {
    console.error(chalk.red('Error:'), (error as Error).message);
    process.exitCode = 1;
  }
}
