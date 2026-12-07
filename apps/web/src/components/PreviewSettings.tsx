import { useEffect, useState, type ReactNode } from 'react';
import { Check } from 'lucide-react';
import { PREVIEW_PORT_TOKEN, PreviewSettingsSchema, type Project } from '#shared';
import { ApiError, api } from '../api.ts';
import { requests, textDrafts, useRequest, useTextDraft } from '../pr/data.ts';
import { Button, Field, Input, SettingsSection } from './ui/index.ts';

type FieldErrors = { command: string | null; path: string | null };
const NO_ERRORS: FieldErrors = { command: null, path: null };

/**
 * Which field the server refused. Its schema is shared, so its answer for each field is the schema's; what only the
 * server can tell about the command has its own code.
 */
function fieldErrors(error: unknown, value: { command: string; path: string }): FieldErrors {
  if (!(error instanceof ApiError)) return NO_ERRORS;
  if (error.code === 'PREVIEW_COMMAND') return { ...NO_ERRORS, command: error.message };
  if (error.code !== 'INVALID_INPUT') return NO_ERRORS;
  const issues = PreviewSettingsSchema.safeParse(value).error?.issues ?? [];
  const of = (field: keyof FieldErrors) => issues.find((i) => i.path[0] === field)?.message ?? null;
  return { command: of('command'), path: of('path') };
}

/** How a task's worktree is set up and how the project's app runs from it. */
export function PreviewSettings({ project, onRefresh }: { project: Project; onRefresh: () => void }) {
  return (
    <>
      <WorktreeSetupSettings project={project} onRefresh={onRefresh} />
      <AppPreviewSettings project={project} onRefresh={onRefresh} />
    </>
  );
}

/** How the project's app runs from a task's worktree. Checked by the server; its answer is shown at the field. */
function AppPreviewSettings({ project, onRefresh }: { project: Project; onRefresh: () => void }) {
  const saved = project.settings.preview;
  const keys = { command: `preview.command:${project.id}`, path: `preview.path:${project.id}`, request: `settings.preview:${project.id}` };
  const command = useTextDraft(keys.command) ?? saved?.command ?? '';
  const path = useTextDraft(keys.path) ?? saved?.path ?? '/';
  const { pending, error } = useRequest(keys.request);
  const [refused, setRefused] = useState(NO_ERRORS);
  const [done, setDone] = useState(false);
  const next = command.trim() === '' ? null : { command: command.trim(), path: path.trim() };
  const unchanged = next === null ? saved === null : saved !== null && next.command === saved.command && next.path === saved.path;
  const elsewhere = error !== null && refused.command === null && refused.path === null;

  function edit(key: string, text: string) {
    setDone(false);
    setRefused(NO_ERRORS);
    requests.dismiss(keys.request);
    textDrafts.set(key, text);
  }

  async function save() {
    const ok = await requests.run(keys.request, async () => {
      try {
        await api.updateProject(project.id, { settings: { preview: next } });
      } catch (e) {
        if (next) setRefused(fieldErrors(e, next));
        throw e;
      }
    });
    if (!ok) return;
    setDone(true);
    onRefresh();
  }

  // Typed text that is what the project has is no draft (any more).
  useEffect(() => {
    if (!unchanged || next === null) return;
    textDrafts.drop(keys.command);
    textDrafts.drop(keys.path);
  }, [unchanged, next === null, keys.command, keys.path]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <SettingsSection title="App preview" description="Runs your app from a task’s worktree, so you can try a change before merging it.">
      <div className="grid grid-cols-1 gap-x-5 gap-y-4 md:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <Field label="Command" hint={refused.command !== null ? <FieldError>{refused.command}</FieldError> : `${PREVIEW_PORT_TOKEN} is the port to listen on (also in PORT). Runs without a shell.`}>
          <Input
            mono
            aria-label="Preview command"
            aria-invalid={refused.command !== null || undefined}
            value={command}
            readOnly={pending}
            placeholder={`npm run dev -- --port ${PREVIEW_PORT_TOKEN}`}
            onChange={(e) => edit(keys.command, e.target.value)}
          />
        </Field>
        <Field label="Path" hint={refused.path !== null ? <FieldError>{refused.path}</FieldError> : undefined}>
          <Input
            mono
            aria-label="Preview path"
            aria-invalid={refused.path !== null || undefined}
            value={path}
            readOnly={pending}
            placeholder="/"
            onChange={(e) => edit(keys.path, e.target.value)}
          />
        </Field>
      </div>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
        {elsewhere ? (
          <FieldError>{error}</FieldError>
        ) : done && unchanged ? (
          <span role="status" className="inline-flex items-center gap-1 text-xs text-[var(--approved)]">
            <Check className="size-3.5" />
            Saved
          </span>
        ) : (
          <span />
        )}
        <Button disabled={pending || unchanged} onClick={() => void save()}>
          {pending ? 'Saving…' : 'Save App Preview'}
        </Button>
      </div>
    </SettingsSection>
  );
}

/**
 * The command run once in each new task worktree before its worker starts (e.g. `npm ci`). Checked by the server
 * (no shell, so no shell operators); its answer is shown at the field.
 */
function WorktreeSetupSettings({ project, onRefresh }: { project: Project; onRefresh: () => void }) {
  const saved = project.settings.setupCommand;
  const keys = { command: `setup.command:${project.id}`, request: `settings.setup:${project.id}` };
  const command = useTextDraft(keys.command) ?? saved;
  const { pending, error } = useRequest(keys.request);
  const [refused, setRefused] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const next = command.trim();
  const unchanged = next === saved;
  const tooLong = next.length > SETUP_COMMAND_MAX;
  const elsewhere = error !== null && refused === null;

  function edit(text: string) {
    setDone(false);
    setRefused(null);
    requests.dismiss(keys.request);
    textDrafts.set(keys.command, text);
  }

  async function save() {
    const ok = await requests.run(keys.request, async () => {
      try {
        await api.updateProject(project.id, { settings: { setupCommand: next } });
      } catch (e) {
        if (e instanceof ApiError && (e.code === 'SETUP_COMMAND' || e.code === 'INVALID_INPUT')) setRefused(e.message);
        throw e;
      }
    });
    if (!ok) return;
    setDone(true);
    onRefresh();
  }

  // Typed text that is what the project has is no draft (any more).
  useEffect(() => {
    if (unchanged) textDrafts.drop(keys.command);
  }, [unchanged, keys.command]);

  const hint =
    refused !== null ? (
      <FieldError>{refused}</FieldError>
    ) : tooLong ? (
      <FieldError>{`At most ${SETUP_COMMAND_MAX} characters.`}</FieldError>
    ) : (
      'Runs once in each new task worktree, before its worker starts, without a shell (no &&, | or $). If it fails, the task stops with a blocker in the Inbox. Leave empty for none.'
    );
  return (
    <SettingsSection title="Worktree setup" description="Prepares a task’s new worktree, e.g. installs its dependencies.">
      <Field label="Setup command" hint={hint}>
        <Input
          mono
          aria-label="Worktree setup command"
          aria-invalid={refused !== null || tooLong || undefined}
          value={command}
          readOnly={pending}
          placeholder="npm ci"
          onChange={(e) => edit(e.target.value)}
        />
      </Field>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
        {elsewhere ? (
          <FieldError>{error}</FieldError>
        ) : done && unchanged ? (
          <span role="status" className="inline-flex items-center gap-1 text-xs text-[var(--approved)]">
            <Check className="size-3.5" />
            Saved
          </span>
        ) : (
          <span />
        )}
        <Button disabled={pending || unchanged || tooLong} onClick={() => void save()}>
          {pending ? 'Saving…' : 'Save Setup Command'}
        </Button>
      </div>
    </SettingsSection>
  );
}

/** As `ProjectSettingsSchema.setupCommand`. */
const SETUP_COMMAND_MAX = 500;

function FieldError({ children }: { children: ReactNode }) {
  return (
    <span role="alert" className="min-w-0 text-xs text-[var(--danger)] [overflow-wrap:anywhere]">
      {children}
    </span>
  );
}
