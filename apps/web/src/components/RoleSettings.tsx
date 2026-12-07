import { useEffect, useMemo, useState } from 'react';
import { Check, ShieldCheck, TriangleAlert } from 'lucide-react';
import type { AgentRoleConfig, ModelFamily, Project, ProviderKind, ProviderStatus } from '#shared';
import { api } from '../api.ts';
import { FamilyIcon } from './BrandIcons.tsx';
import { Badge, Button, Field, Input, Notice, Select, SettingsSection, Switch, Textarea } from './ui/index.ts';

type RoleId = AgentRoleConfig['role'];

const ROLES: Array<{ id: RoleId; label: string; hint: string }> = [
  { id: 'pm', label: 'Product Lead', hint: 'Frames intent, writes the Spec' },
  { id: 'architect', label: 'Architect', hint: 'Tech plan and the cross-family challenge pass' },
  { id: 'designer', label: 'Designer', hint: 'Design doc and HTML mockups' },
  { id: 'orchestrator', label: 'Orchestrator', hint: 'Schedules workers, keeps a long-lived context' },
  { id: 'worker', label: 'Worker', hint: 'Writes the code in a task worktree' },
  { id: 'reviewer', label: 'Reviewer', hint: 'Adversarial simplicity & TigerStyle review' },
];

const FAMILY_LABEL: Record<ModelFamily, string> = {
  claude: 'Claude',
  openai: 'OpenAI',
  gemini: 'Gemini',
  open: 'Open models',
  fake: 'Simulator',
};

type RoleDraft = { provider: ProviderKind; model: string };

/** Pairs where model diversity is the point: a reviewer that shares the worker's blind spots catches less. */
const PAIRINGS: Array<{ a: RoleId; b: RoleId; why: string }> = [
  { a: 'reviewer', b: 'worker', why: 'An independent reviewer catches what the worker family misses.' },
  { a: 'architect', b: 'pm', why: 'The challenge pass is only adversarial across families.' },
];

/**
 * Per-project role → provider/model assignment, verification commands and review/handoff
 * knobs. Saved with `PATCH /api/projects/:id` (settings are merged shallowly server-side,
 * so the full `roles` map is always sent).
 */
export function RoleSettings({
  project,
  providers,
  onRefresh,
}: {
  project: Project;
  providers: ProviderStatus[];
  onRefresh: () => void;
}) {
  const fromProject = () => {
    const out: Partial<Record<RoleId, RoleDraft>> = {};
    for (const r of ROLES) {
      const cfg = project.settings.roles[r.id];
      if (cfg) out[r.id] = { provider: cfg.provider, model: cfg.model };
    }
    return out;
  };

  const [roles, setRoles] = useState<Partial<Record<RoleId, RoleDraft>>>(fromProject);
  const [checks, setChecks] = useState(project.settings.checkCommands.join('\n'));
  const [verifyUrl, setVerifyUrl] = useState(project.settings.verifyUrl ?? '');
  const [threshold, setThreshold] = useState(project.settings.handoffThreshold);
  const [tiger, setTiger] = useState(project.settings.tigerStyleReview);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  // Re-seed when the project changes, or when these settings were saved elsewhere (not when another one was).
  const { checkCommands, verifyUrl: savedUrl, handoffThreshold, tigerStyleReview } = project.settings;
  const saved = JSON.stringify([project.settings.roles, checkCommands, savedUrl, handoffThreshold, tigerStyleReview]);
  useEffect(() => {
    setRoles(fromProject());
    setChecks(project.settings.checkCommands.join('\n'));
    setVerifyUrl(project.settings.verifyUrl ?? '');
    setThreshold(project.settings.handoffThreshold);
    setTiger(project.settings.tigerStyleReview);
    setNotice(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id, saved]);

  const byId = useMemo(() => new Map(providers.map((p) => [p.id, p])), [providers]);
  /** A role with no provider, or the `fake` one, runs on the offline simulator: canned output, no real model. */
  const onSimulator = (role: RoleId): boolean => {
    const cfg = roles[role];
    return !cfg || cfg.provider === 'fake' || byId.get(cfg.provider)?.family === 'fake';
  };
  const simulatorRoles = ROLES.filter((r) => onSimulator(r.id));
  const familyOf = (role: RoleId): ModelFamily | null => {
    const cfg = roles[role];
    return cfg ? (byId.get(cfg.provider)?.family ?? null) : null;
  };

  function pickProvider(role: RoleId, value: string) {
    if (value === '') {
      setRoles((cur) => {
        const next = { ...cur };
        delete next[role];
        return next;
      });
      return;
    }
    const provider = value as ProviderKind;
    const status = byId.get(provider);
    setRoles((cur) => ({ ...cur, [role]: { provider, model: status?.defaultModel ?? '' } }));
  }

  function pickModel(role: RoleId, model: string) {
    setRoles((cur) => {
      const existing = cur[role];
      return existing ? { ...cur, [role]: { ...existing, model } } : cur;
    });
  }

  async function save() {
    for (const [role, cfg] of Object.entries(roles)) {
      if (cfg && cfg.model.trim() === '') {
        setNotice({ ok: false, text: `Choose a model for ${role}, or switch it back to the default.` });
        return;
      }
    }
    setBusy(true);
    setNotice(null);
    try {
      const cleanRoles: Record<string, RoleDraft> = {};
      for (const [role, cfg] of Object.entries(roles)) {
        if (cfg) cleanRoles[role] = { provider: cfg.provider, model: cfg.model.trim() };
      }
      await api.updateProject(project.id, {
        settings: {
          roles: cleanRoles,
          checkCommands: checks
            .split('\n')
            .map((l) => l.trim())
            .filter(Boolean),
          // An empty string clears it (undefined would be dropped from the JSON and keep the old value).
          verifyUrl: verifyUrl.trim(),
          handoffThreshold: threshold,
          tigerStyleReview: tiger,
        },
      });
      setNotice({ ok: true, text: 'Saved. New sessions use these assignments.' });
      onRefresh();
    } catch (e) {
      setNotice({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsSection
      title="Roles & models"
      description="Give each role its own provider and model. An unassigned role runs on the offline simulator, not a real model."
    >
     <div className="space-y-5">
      {simulatorRoles.length > 0 && (
        <Notice tone="draft" role="status">
          <TriangleAlert className="mt-px" />
          <span>
            {simulatorRoles.length === ROLES.length ? 'Every role' : simulatorRoles.map((r) => r.label).join(', ')}{' '}
            {simulatorRoles.length === 1 ? 'runs' : 'run'} on the <strong>offline simulator</strong>: canned output, no real
            model. Assign a provider to get real work.
          </span>
        </Notice>
      )}
      <div className="divide-y divide-[var(--line)] overflow-hidden rounded-lg border border-[var(--line)]">
        {ROLES.map((r) => {
          const cfg = roles[r.id];
          const status = cfg ? byId.get(cfg.provider) : undefined;
          const family = familyOf(r.id);
          const pairing = PAIRINGS.find((p) => p.a === r.id);
          const partnerFamily = pairing ? familyOf(pairing.b) : null;
          const partnerLabel = pairing ? ROLES.find((x) => x.id === pairing.b)?.label : undefined;
          const listId = `models-${project.id}-${r.id}`;
          return (
            <div key={r.id} className="px-4 py-3 grid grid-cols-1 md:grid-cols-[180px_1fr] items-start gap-x-4 gap-y-2">
              <div className="md:pt-1.5">
                <div className="flex items-center gap-1.5 text-xs font-medium">
                  <FamilyIcon family={family ?? 'fake'} className="size-3.5" />
                  {r.label}
                </div>
                <div className="text-[11px] leading-snug text-[var(--ink-3)]">{r.hint}</div>
                {onSimulator(r.id) && (
                  <Badge tone="draft" className="mt-1">
                    <TriangleAlert />
                    Simulator
                  </Badge>
                )}
              </div>
              <div className="space-y-2 min-w-0">
                <div className="flex flex-wrap gap-2">
                  <Select
                    aria-label={`${r.label} provider`}
                    className="min-w-[200px] flex-1 basis-0"
                    value={cfg?.provider ?? ''}
                    onValueChange={(v) => pickProvider(r.id, v)}
                    options={[
                      { value: '', label: 'Unassigned: offline simulator (no real model)' },
                      ...providers.map((p) => ({
                        value: p.id as string,
                        label: p.label,
                        detail: p.available ? undefined : 'unavailable',
                        disabled: !p.available && cfg?.provider !== p.id,
                      })),
                    ]}
                  />
                  <Input
                    aria-label={`${r.label} model`}
                    list={listId}
                    mono
                    value={cfg?.model ?? ''}
                    disabled={!cfg}
                    onChange={(e) => pickModel(r.id, e.target.value)}
                    placeholder={cfg ? 'model' : 'simulator default'}
                    className="min-w-[160px] flex-1 basis-0"
                  />
                  <datalist id={listId}>
                    {(status?.models ?? []).map((m) => (
                      <option key={m} value={m} />
                    ))}
                  </datalist>
                </div>

                {cfg && status && !status.available && (
                  <div className="text-[11px] text-[var(--draft)]">
                    {status.label} isn’t ready{status.reason ? ` — ${status.reason}` : ''}. Runs will fail until it is.
                  </div>
                )}

                {pairing && cfg && family && partnerFamily && (
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                    {family === 'fake' || partnerFamily === 'fake' ? (
                      <Badge>Simulator: no real cross-check</Badge>
                    ) : family === partnerFamily ? (
                      <Badge tone="draft">
                        <TriangleAlert />
                        Same family as {partnerLabel} ({FAMILY_LABEL[family]})
                      </Badge>
                    ) : (
                      <Badge tone="approved">
                        <ShieldCheck />
                        Cross-family · {FAMILY_LABEL[family]} vs {FAMILY_LABEL[partnerFamily]} {partnerLabel}
                      </Badge>
                    )}
                    <span className="text-[var(--ink-3)]">{pairing.why}</span>
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-x-5 gap-y-4">
        <Field label="Check commands" hint="One per line, run in each task worktree.">
          <Textarea
            rows={5}
            mono
            value={checks}
            onChange={(e) => setChecks(e.target.value)}
            placeholder={'npm run typecheck\nnpm test'}
          />
        </Field>
        <div className="space-y-4">
          <Field label="Verify URL" hint="Playwright / DevTools target. Optional.">
            <Input mono value={verifyUrl} onChange={(e) => setVerifyUrl(e.target.value)} placeholder="http://localhost:5173" />
          </Field>
          <Field
            label="Handoff threshold"
            aside={`${Math.round(threshold * 100)}%`}
            hint="Compile a fresh session from SQLite at this fill ratio. Never lossy auto-compaction."
          >
            <input
              type="range"
              min={0.4}
              max={0.85}
              step={0.05}
              value={threshold}
              onChange={(e) => setThreshold(Number(e.target.value))}
              className="h-5 w-full cursor-pointer"
            />
          </Field>
        </div>
      </div>
      <Switch
        checked={tiger}
        onCheckedChange={setTiger}
        label="TigerStyle safety review"
        hint="Reviewer also checks bounds, assertions and small explicit functions."
      />

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--line)] pt-4">
        {notice ? (
          <span
            role={notice.ok ? 'status' : 'alert'}
            className="inline-flex items-center gap-1 text-xs"
            style={{ color: notice.ok ? 'var(--approved)' : 'var(--danger)' }}
          >
            {notice.ok && <Check className="size-3.5" />}
            {notice.text}
          </span>
        ) : (
          <span />
        )}
        <Button variant="primary" disabled={busy} onClick={save}>
          {busy ? 'Saving…' : 'Save Roles & Settings'}
        </Button>
      </div>
     </div>
    </SettingsSection>
  );
}
