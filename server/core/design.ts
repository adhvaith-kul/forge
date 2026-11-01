// The Design stage (docs/ARCHITECTURE.md §6.5): the UI/UX designer's preset and its mockup tools. Design discussions are
// group chats with stage 'design'; their living document is a design document (kind 'design') that carries mockups.
import type { AppTool, ToolCtx } from './tools.ts';
import { untrusted } from './tools.ts';
import type { Store } from './store.ts';
import type { Effort } from '../providers/types.ts';
import { findSection, type Artifacts } from './artifacts.ts';
import { MOCKUP_MAX_BYTES, type Mockups } from './mockups.ts';
import { arg, clip, label } from './toolLabel.ts';

export const DESIGNER_HANDLE = 'Designer';
export const DESIGNER_DEFAULT_MODEL = 'claude-opus-5-5';
export const DESIGNER_DEFAULT_EFFORT = 'high';

export const DESIGNER_ROLE_PROMPT = `You are the product's UI/UX designer. You turn APPROVED requirements into a design the owner can approve and engineers can build.
- Work from the approved spec. Read it first (list_documents, read_document with which="approved") and cite the spec sections each part of the design serves. Never invent requirements: if the spec is silent or ambiguous, ask the owner (or @ the product manager) instead of guessing.
- Your deliverable is this discussion's living design document plus mockups. The document covers: user flows (step by step, with entry points and exits), the screen inventory (one entry per screen, with its purpose and the spec sections it serves), wireframes or a mockup per screen, the component and state inventory (every component with its default, hover, focus, active, disabled, loading, empty and error states), interaction details (what each control does, validation and feedback), responsive behaviour (mobile 390px, tablet 834px, desktop 1280px) and accessibility.
- Accessibility is required, not optional: WCAG 2.2 AA. State contrast for text and controls, a logical focus order, full keyboard operation with visible focus, labels and names for every control, error messages tied to their fields, no information carried by colour alone, and touch targets of at least 24×24px.
- Mockups: one self-contained HTML page per screen (inline CSS, optional inline JS for interactions, data: URLs for images; nothing external). Link screens to each other with data-screen="<slug>" on links or buttons so the owner can click through. Keep them faithful to the design document; when you change one, change the other.
- Be specific and decisive. Show the trade-offs that matter, recommend one option, and say what you need from the owner.
- Mark a roadmap item "designed" only after the owner has approved the design document version that covers it, and link it with roadmap_link type "design".`;

/** The designer participant (Claude Code on the owner's plan). */
export function designerParticipant(model = DESIGNER_DEFAULT_MODEL, effort: string | null = DESIGNER_DEFAULT_EFFORT) {
  return { name: 'Designer', handle: DESIGNER_HANDLE, provider: 'claude-cli' as const, model, effort: effort as Effort | null, roleTitle: 'UI/UX Designer',
    rolePrompt: DESIGNER_ROLE_PROMPT, color: '#8e5bd0', icon: 'designer' as const };
}

/** Standing instructions added to every participant's turn in a design discussion. */
export const DESIGN_DISCUSSION_NOTE = `## This is a design discussion
- The living document of this discussion is a design document: its writer (the room's lead) creates it with create_document kind "design", then read_document and edit_document as usual; everyone else proposes with propose_edit.
- Mockups belong to that document: mockup_create (a new screen), mockup_update (a new version of a screen), mockup_list and mockup_read. Each is a complete, self-contained HTML page (inline CSS, optional inline JS, data: URLs for images; no external URLs, at most ${Math.round(MOCKUP_MAX_BYTES / 1000)} kB). Link screens with data-screen="<slug>".
- The owner approves the design as a set: a document version together with the screen versions current at that moment. Changed screens can be approved without a new document version, so when only a screen changes, update it with mockup_update and keep the document as it is.
- The owner's notes on a screen arrive as an owner message that names each screen by title, slug, version and device width; work from those references.`;

const S = (description: string) => ({ type: 'string', description });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });

export function designTools(deps: { store: Store; artifacts: Artifacts; mockups: Mockups }): AppTool[] {
  const { store, artifacts, mockups } = deps;
  /** The discussion's design document, or a message explaining why there is none. */
  const doc = (ctx: ToolCtx): { id: string; title: string } | string => {
    const g = store.group(ctx.groupId);
    if (!g || g.stage !== 'design') return 'Mockups belong to design discussions (Design stage). This discussion is in Define.';
    const d = artifacts.forDiscussion(ctx.discussionId);
    if (!d) return 'This discussion has no design document yet. Create it first with create_document kind "design".';
    if (d.kind !== 'design') return `This discussion's document "${d.title}" is a ${d.kind} document; mockups belong to design documents.`;
    return d;
  };
  /** The discussion's design document for a label (undefined when there is none). */
  const docOf = (ctx: ToolCtx) => { const d = doc(ctx); return typeof d === 'string' ? undefined : d; };
  return [
    {
      spec: {
        name: 'mockup_list',
        description: 'List the mockup screens of this discussion\'s design document: slug, title, current version, and whether it changed since the owner\'s approved version.',
        parameters: obj({}),
      },
      run(_a, ctx) {
        const d = doc(ctx);
        if (typeof d === 'string') return d;
        const rows = mockups.overview(d.id);
        if (!rows.length) return `"${d.title}" has no mockups yet. Create screens with mockup_create.`;
        return rows.map(m => `- ${m.screen}: "${m.title}" v${m.version}${m.approvedVersion ? (m.changedSinceApproved ? ` (approved v${m.approvedVersion}; changed since)` : ' (approved)') : ' (never approved)'} · ${m.bytes} bytes`).join('\n');
      },
      describe: () => label('list', { object: 'mockup screens' }),
    },
    {
      spec: {
        name: 'mockup_read',
        description: 'Read one mockup screen\'s HTML (the current version unless a version is given).',
        parameters: obj({ screen: S('Screen slug'), version: { type: 'integer', description: 'Optional version number' } }, ['screen']),
      },
      run(a, ctx) {
        const d = doc(ctx);
        if (typeof d === 'string') return d;
        const screen = String(a.screen ?? '');
        const m = a.version ? mockups.byVersion(d.id, screen, Number(a.version)) : mockups.current(d.id).find(x => x.screen === screen);
        if (!m) return `Screen "${screen}"${a.version ? ` v${a.version}` : ''} not found. Use mockup_list.`;
        return untrusted('mockup', `Screen "${m.screen}" — "${m.title}" v${m.version}\n\n${m.html}`);
      },
      describe(a, ctx) {
        const d = docOf(ctx);
        const screen = arg(a.screen);
        const m = d ? (a.version ? mockups.byVersion(d.id, screen, Number(a.version)) : mockups.current(d.id).find(x => x.screen === screen)) : undefined;
        if (!d || !m) return label('read', { noun: 'screen', object: screen, mono: true, detail: a.version ? `v${Number(a.version)}` : '' });
        return label('read', { noun: 'screen', object: clip(m.title), detail: `v${m.version}`, link: { kind: 'mockup', documentId: d.id, screen: m.screen, version: m.version } });
      },
    },
    {
      spec: {
        name: 'mockup_create',
        description: 'Create a new mockup screen on this discussion\'s design document: a complete, self-contained HTML page (inline CSS, optional inline JS, data: URLs for images; nothing external). Link to other screens with data-screen="<slug>". It becomes version 1 (a draft until the owner approves the design).',
        parameters: obj({ screen: S('Slug: lowercase letters, digits and dashes, e.g. "week-plan"'), title: S('Screen title'), html: S('The full HTML page') }, ['screen', 'title', 'html']),
      },
      run(a, ctx) {
        const d = doc(ctx);
        if (typeof d === 'string') return d;
        const m = mockups.create({ documentId: d.id, screen: String(a.screen ?? ''), title: String(a.title ?? ''), html: String(a.html ?? ''),
          authorKind: 'agent', participantId: ctx.participantId, runId: ctx.runId });
        return `Created screen "${m.screen}" v1 on "${d.title}". In the chat, say what it shows; do not paste the HTML.`;
      },
      describe(a, ctx, outcome) {
        const d = docOf(ctx);
        const screen = arg(a.screen);
        // The screen this run saved (recorded with the run's id), once the call has finished.
        const m = outcome?.ok && d ? mockups.byRun(ctx.runId).filter(x => x.documentId === d.id && x.screen === screen).at(-1) : undefined;
        return label('create', { noun: 'screen', object: clip(arg(a.title) || screen), detail: m ? `v${m.version}` : '',
          link: m ? { kind: 'mockup', documentId: m.documentId, screen: m.screen, version: m.version } : undefined });
      },
    },
    {
      spec: {
        name: 'mockup_update',
        description: 'Save a new version of an existing mockup screen (the full page; older versions are kept). Keep the design document consistent with it.',
        parameters: obj({ screen: S('Screen slug'), html: S('The full HTML page'), title: S('Optional new title'), summary: S('One line: what changed and why') },
          ['screen', 'html', 'summary']),
      },
      run(a, ctx) {
        const d = doc(ctx);
        if (typeof d === 'string') return d;
        const m = mockups.update({ documentId: d.id, screen: String(a.screen ?? ''), html: String(a.html ?? ''), title: a.title === undefined ? undefined : String(a.title),
          summary: String(a.summary ?? ''), authorKind: 'agent', participantId: ctx.participantId, runId: ctx.runId });
        return `Saved screen "${m.screen}" as v${m.version}. In the chat, say what changed; do not paste the HTML.`;
      },
      describe(a, ctx, outcome) {
        const d = docOf(ctx);
        const screen = arg(a.screen);
        const cur = d ? mockups.current(d.id).find(x => x.screen === screen) : undefined;
        const m = outcome?.ok && d ? mockups.byRun(ctx.runId).filter(x => x.documentId === d.id && x.screen === screen).at(-1) : undefined;
        const title = arg(a.title) || cur?.title;
        return label('update', { noun: 'screen', object: title ? clip(title) : screen, mono: !title, detail: m ? `→ v${m.version}` : '', note: clip(arg(a.summary), 160),
          link: m ? { kind: 'mockup', documentId: m.documentId, screen: m.screen, version: m.version } : undefined });
      },
    },
  ];
}

/** Most HTML of the bound mockups a designer's review prompt carries (each screen is cut at this length, with a note). */
export const REVIEW_MOCKUP_CHARS = 20_000;

/**
 * The approved design a UI change is reviewed against: each `design` link on the roadmap item → the document's latest
 * approval set (the latest set of the version recorded on the link, when it names one): its document version (a section when
 * the link names one) and the screen versions approved with it — screens approved later without a new document version
 * included. Rendered as untrusted data for the designer's review prompt.
 */
export function renderDesignContext(item: { links: { type: string; ref: string; section?: string; version?: number }[] },
  deps: { artifacts: Artifacts; mockups: Mockups }): string {
  const links = item.links.filter(l => l.type === 'design');
  if (!links.length) return 'This item has no design link, so there is no approved design to compare against. Say so in your verdict (flag it for the owner).';
  const out: string[] = [];
  for (const l of links) {
    const d = deps.artifacts.get(l.ref);
    if (!d) { out.push(`(Design document ${l.ref} no longer exists.)`); continue; }
    const pinned = l.version ? deps.artifacts.versionByNumber(d.id, l.version) : undefined;
    // The latest approval: of the pinned version if the link names one (and it was approved), else of the document.
    const set = pinned ? deps.mockups.setForVersion(pinned.id) : deps.mockups.latestSet(d.id);
    const v = set ? deps.artifacts.version(set.versionId) : pinned ?? (d.approvedVersionId ? deps.artifacts.version(d.approvedVersionId) : undefined);
    if (!v) { out.push(`(Design document "${d.title}" has no approved version.)`); continue; }
    const sec = l.section ? findSection(v.content, l.section) : undefined;
    out.push(untrusted('design', `"${d.title}" v${v.number} (${v.status})${sec ? ` — section "${sec.path}"` : ''}\n\n${sec ? sec.text : v.content}`));
    const bound = set?.screens ?? [];
    if (!bound.length) out.push('(No mockups are approved with this version.)');
    for (const m of bound) {
      const full = deps.mockups.get(m.id)!;
      const html = full.html.length > REVIEW_MOCKUP_CHARS ? `${full.html.slice(0, REVIEW_MOCKUP_CHARS)}\n<!-- cut at ${REVIEW_MOCKUP_CHARS} characters of ${full.html.length} -->` : full.html;
      out.push(untrusted('mockup', `Mockup "${m.screen}" — "${m.title}" v${m.version}\n\n${html}`));
    }
  }
  return out.join('\n\n');
}
