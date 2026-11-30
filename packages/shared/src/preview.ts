import { z } from 'zod';

export const PREVIEW_LIMITS = {
  maxRunning: 3,
  maxLines: 500,
  maxLineChars: 1_000,
  /** From before anything is started until the app itself answers on its port. */
  readyTimeoutMs: 60_000,
  /** Within that: how long the process that supervises the app may take to say that it started it. */
  answerTimeoutMs: 5_000,
  readyPollMs: 200,
  killGraceMs: 5_000,
} as const;

/** The one placeholder a preview command may use; replaced by the port inside an argument. */
export const PREVIEW_PORT_TOKEN = '{port}';

export const PreviewSettingsSchema = z
  .object({
    /** Executable + arguments, never a shell. The server checks that it parses. */
    command: z.string().trim().min(1, 'Enter a command').max(1_000),
    path: z.string().max(2_000).regex(/^\/(?!\/)[^\s\\]*$/, 'Path must start with one "/" and contain no spaces or backslashes'),
  })
  .strict();
export type PreviewSettings = z.infer<typeof PreviewSettingsSchema>;

export type PreviewStatus = 'starting' | 'running' | 'stopped' | 'failed';

/** The app preview of one task. `stopped` with nothing else set when it was never started. */
export interface PreviewInfo {
  projectId: string;
  taskId: string;
  status: PreviewStatus;
  /** Set while running: the address that accepted a connection, plus the configured path. */
  url: string | null;
  port: number | null;
  startedAt: string | null;
  /** Why it failed. */
  error: string | null;
  exitCode: number | null;
  signal: string | null;
  /** The last output lines (stdout and stderr), oldest first. */
  lines: string[];
}

/** An editor the server can open a worktree in. */
export interface EditorInfo {
  id: string;
  label: string;
}
