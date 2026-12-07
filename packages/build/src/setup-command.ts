import { InvariantError, SETUP_COMMAND_MAX } from '#shared';
import { splitCommandSafe } from './verifier.ts';

/**
 * A project's worktree setup command as the argv it runs (no shell), or null when it is empty (no setup). The one
 * check for it, on save and before a run: at most {@link SETUP_COMMAND_MAX} characters once trimmed, plain executable
 * + arguments ({@link splitCommandSafe}), a non-empty executable and no NUL byte anywhere. Throws `SETUP_COMMAND`.
 */
export function parseSetupCommand(command: string): string[] | null {
  const trimmed = command.trim();
  if (trimmed === '') return null;
  if (trimmed.length > SETUP_COMMAND_MAX) {
    throw new InvariantError('SETUP_COMMAND', `The worktree setup command is longer than ${SETUP_COMMAND_MAX} characters`);
  }
  let argv: string[];
  try {
    argv = splitCommandSafe(trimmed);
  } catch (err) {
    throw new InvariantError('SETUP_COMMAND', `Worktree setup command: ${(err as Error).message}`);
  }
  if (argv.some((a) => a.includes('\0'))) throw new InvariantError('SETUP_COMMAND', 'The worktree setup command must not contain NUL bytes');
  if (argv[0]!.length === 0) throw new InvariantError('SETUP_COMMAND', 'The worktree setup command needs an executable');
  return argv;
}
