// Mockups: the UI/UX designer's HTML/CSS screens, attached to a design document (docs/ARCHITECTURE.md §6.5).
// One immutable row per screen version. Pages are self-contained (inline CSS, optional inline JS) and are only ever
// rendered in a sandboxed iframe with a CSP that blocks the network, so they cannot reach the app or the internet.
// Approving a design document version binds the mockup versions current at that moment (design_approvals).
import { randomBytes } from 'node:crypto';
import { newId, nowIso, tx, type Db } from '../db/index.ts';
import type { Artifacts } from './artifacts.ts';

export interface Mockup {
  id: string; projectId: string; documentId: string; screen: string; title: string; html: string; version: number;
  summary: string; authorKind: 'agent' | 'owner'; participantId: string | null; runId: string | null; createdAt: string;
}
/** A mockup without its HTML (lists). */
export type MockupInfo = Omit<Mockup, 'html'> & { bytes: number };

export class MockupError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

/** Largest page a mockup may be (bytes of UTF-8). */
export const MOCKUP_MAX_BYTES = 200_000;
/** Screens per design document. */
export const MOCKUP_MAX_SCREENS = 60;
/** A screen slug: lowercase letters, digits and dashes (it names the screen in links: data-screen="<slug>"). */
export const SCREEN_SLUG = /^[a-z0-9][a-z0-9-]{0,47}$/;

/** data: URLs are allowed (inline images and fonts); they are blanked out before the external-reference check. */
const DATA_ATTR = /\b(src|href|srcset|poster|data|xlink:href)\s*=\s*(["']?)\s*data:/gi;
const DATA_URL = /url\(\s*(["']?)\s*data:/gi;
/**
 * External references a page may not contain (the sandbox's CSP blocks them anyway; refusing them up front keeps mockups
 * honestly self-contained). Explicit patterns: an attribute or CSS url() whose value starts with a scheme or "//", and @import.
 */
const EXTERNAL_REFS = [
  /\b(?:src|href|action|formaction|srcset|poster|data|xlink:href)\s*=\s*["']?\s*(?:[a-z][a-z0-9+.-]*:|\/\/)/i,
  /url\(\s*["']?\s*(?:[a-z][a-z0-9+.-]*:|\/\/)/i,
  /@import\b/i,
];

export function validateMockupHtml(html: unknown): string {
  if (typeof html !== 'string' || !html.trim()) throw new MockupError('html must be a non-empty page.');
  const bytes = Buffer.byteLength(html, 'utf8');
  if (bytes > MOCKUP_MAX_BYTES) throw new MockupError(`The page is ${bytes} bytes; a mockup may be at most ${MOCKUP_MAX_BYTES} bytes. Simplify it or split it into screens.`);
  const cleaned = html.replace(DATA_ATTR, '$1=$2inline-data').replace(DATA_URL, 'url($1inline-data');
  for (const re of EXTERNAL_REFS) {
    const m = re.exec(cleaned);
    if (m) throw new MockupError(`The page references something outside itself (${m[0].trim().slice(0, 60)}). Mockups must be self-contained: inline CSS and JS, data: URLs for images; link other screens with data-screen="<slug>".`);
  }
  return html;
}

type Row = Record<string, any>;
const map = (r: Row): Mockup => ({ id: r.id, projectId: r.project_id, documentId: r.document_id, screen: r.screen, title: r.title, html: r.html,
  version: r.version, summary: r.summary, authorKind: r.author_kind, participantId: r.participant_id, runId: r.run_id, createdAt: r.created_at });
const info = (m: Mockup): MockupInfo => { const { html, ...rest } = m; return { ...rest, bytes: Buffer.byteLength(html, 'utf8') }; };

export class Mockups {
  readonly db: Db;
  private readonly artifacts: Artifacts;
  constructor(db: Db, artifacts: Artifacts) {
    this.db = db;
    this.artifacts = artifacts;
    // An approval of a design document version binds the mockups current at that moment.
    artifacts.onApproved.push(v => { if (this.artifacts.get(v.artifactId)?.kind === 'design') this.snapshot(v.id, v.artifactId); });
  }

  private designDoc(documentId: string) {
    const d = this.artifacts.get(documentId);
    if (!d) throw new MockupError('Document not found.', 404);
    if (d.kind !== 'design') throw new MockupError(`"${d.title}" is a ${d.kind} document; mockups belong to design documents.`);
    return d;
  }

  get(id: string) { const r = this.db.prepare('SELECT * FROM mockups WHERE id=?').get(id); return r ? map(r as Row) : undefined; }

  /** The newest version of each screen, in the order the screens were first created (insertion order). */
  current(documentId: string): Mockup[] {
    return (this.db.prepare(`SELECT m.* FROM mockups m JOIN (SELECT screen, MAX(version) v, MIN(rowid) first FROM mockups WHERE document_id=? GROUP BY screen) x
      ON m.screen = x.screen AND m.version = x.v WHERE m.document_id=? ORDER BY x.first`).all(documentId, documentId) as Row[]).map(map);
  }
  /** Every version of one screen, newest first. */
  history(documentId: string, screen: string): MockupInfo[] {
    return (this.db.prepare('SELECT * FROM mockups WHERE document_id=? AND screen=? ORDER BY version DESC').all(documentId, screen) as Row[]).map(map).map(info);
  }
  /** The mockup versions one run wrote, oldest first (message annotation: the reply's mockup chips). */
  byRun(runId: string): MockupInfo[] {
    return (this.db.prepare('SELECT * FROM mockups WHERE run_id=? ORDER BY rowid').all(runId) as Row[]).map(map).map(info);
  }
  byVersion(documentId: string, screen: string, version: number) {
    const r = this.db.prepare('SELECT * FROM mockups WHERE document_id=? AND screen=? AND version=?').get(documentId, screen, version);
    return r ? map(r as Row) : undefined;
  }

  create(m: { documentId: string; screen: string; title: string; html: string; summary?: string; authorKind: 'agent' | 'owner';
    participantId?: string | null; runId?: string | null }): Mockup {
    const d = this.designDoc(m.documentId);
    if (!SCREEN_SLUG.test(m.screen)) throw new MockupError('screen must be a slug: lowercase letters, digits and dashes (e.g. "week-plan").');
    const title = String(m.title ?? '').trim().slice(0, 120);
    if (!title) throw new MockupError('title is required.');
    const html = validateMockupHtml(m.html);
    return tx(this.db, () => {
      if (this.db.prepare('SELECT 1 FROM mockups WHERE document_id=? AND screen=? LIMIT 1').get(d.id, m.screen)) {
        throw new MockupError(`Screen "${m.screen}" already exists. Use mockup_update to change it.`, 409);
      }
      const screens = (this.db.prepare('SELECT COUNT(DISTINCT screen) n FROM mockups WHERE document_id=?').get(d.id) as Row).n;
      if (screens >= MOCKUP_MAX_SCREENS) throw new MockupError(`A design document can hold at most ${MOCKUP_MAX_SCREENS} screens.`);
      return this.insert(d.projectId, d.id, m.screen, title, html, 1, m.summary ?? 'Created', m);
    });
  }

  update(m: { documentId: string; screen: string; html: string; title?: string; summary: string; authorKind: 'agent' | 'owner';
    participantId?: string | null; runId?: string | null }): Mockup {
    const d = this.designDoc(m.documentId);
    const html = validateMockupHtml(m.html);
    return tx(this.db, () => {
      const cur = this.current(d.id).find(x => x.screen === m.screen);
      if (!cur) throw new MockupError(`Screen "${m.screen}" not found. Use mockup_list to see the screens, or mockup_create for a new one.`, 404);
      if (cur.html === html && (m.title === undefined || m.title.trim() === cur.title)) return cur;
      const title = m.title?.trim() ? m.title.trim().slice(0, 120) : cur.title;
      return this.insert(d.projectId, d.id, m.screen, title, html, cur.version + 1, m.summary, m);
    });
  }

  private insert(projectId: string, documentId: string, screen: string, title: string, html: string, version: number, summary: string,
    by: { authorKind: 'agent' | 'owner'; participantId?: string | null; runId?: string | null }): Mockup {
    const id = newId('mk_');
    this.db.prepare(`INSERT INTO mockups (id, project_id, document_id, screen, title, html, version, summary, author_kind, participant_id, run_id, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, projectId, documentId, screen, title, html, version, String(summary ?? '').slice(0, 300), by.authorKind,
      by.participantId ?? null, by.runId ?? null, nowIso());
    this.db.prepare('UPDATE artifacts SET updated_at=? WHERE id=?').run(nowIso(), documentId);
    return this.get(id)!;
  }

  /**
   * A new approval set: the approved document version + the screen versions current now. Nothing is written when the
   * latest set already binds exactly that (re-approving changes nothing).
   */
  snapshot(versionId: string, documentId: string): ApprovalSet {
    return tx(this.db, () => {
      const current = this.current(documentId);
      const last = this.latestSet(documentId);
      if (last && last.versionId === versionId && last.screens.length === current.length && current.every(m => last.screens.some(x => x.id === m.id))) return last;
      const id = newId('das_');
      this.db.prepare('INSERT INTO design_approval_sets (id, document_id, version_id, created_at) VALUES (?,?,?,?)').run(id, documentId, versionId, nowIso());
      const st = this.db.prepare('INSERT INTO design_approval_screens (set_id, screen, mockup_id) VALUES (?,?,?)');
      for (const m of current) st.run(id, m.screen, m.id);
      return this.set(id)!;
    });
  }

  private set(id: string): ApprovalSet | undefined {
    const r = this.db.prepare('SELECT s.*, v.number FROM design_approval_sets s JOIN artifact_versions v ON v.id = s.version_id WHERE s.id=?').get(id) as Row | undefined;
    if (!r) return undefined;
    const screens = (this.db.prepare(`SELECT m.* FROM design_approval_screens x JOIN mockups m ON m.id = x.mockup_id WHERE x.set_id=?
      ORDER BY (SELECT MIN(y.rowid) FROM mockups y WHERE y.document_id = m.document_id AND y.screen = m.screen)`).all(id) as Row[]).map(map).map(info);
    return { id: r.id, documentId: r.document_id, versionId: r.version_id, number: r.number, createdAt: r.created_at, screens };
  }
  /** The document's current approval: its latest set (undefined when it was never approved). */
  latestSet(documentId: string): ApprovalSet | undefined {
    const r = this.db.prepare('SELECT id FROM design_approval_sets WHERE document_id=? ORDER BY rowid DESC LIMIT 1').get(documentId) as Row | undefined;
    return r ? this.set(r.id) : undefined;
  }
  /** The latest set that approved this document version (undefined when the version was never approved). */
  setForVersion(versionId: string): ApprovalSet | undefined {
    const r = this.db.prepare('SELECT id FROM design_approval_sets WHERE version_id=? ORDER BY rowid DESC LIMIT 1').get(versionId) as Row | undefined;
    return r ? this.set(r.id) : undefined;
  }
  /** The screen versions the latest approval of a document version covers. */
  approvedWith(versionId: string): MockupInfo[] {
    return this.setForVersion(versionId)?.screens ?? [];
  }

  /**
   * Each current screen with its versions and its state against the latest approval set: approved (that version is in
   * the set), changed (another version of it is), new (never approved). Also the screens its page links to
   * (data-screen="<slug>", the explicit attribute the preview's click-through uses).
   */
  overview(documentId: string) {
    this.designDoc(documentId);
    const approved = new Map((this.latestSet(documentId)?.screens ?? []).map(m => [m.screen, m.version]));
    return this.current(documentId).map(m => {
      const appr = approved.get(m.screen) ?? null;
      const state: ScreenState = appr === null ? 'new' : appr === m.version ? 'approved' : 'changed';
      return { ...info(m), approvedVersion: appr, changedSinceApproved: appr !== m.version, state,
        versions: this.history(documentId, m.screen).map(h => h.version), links: screenLinks(m.html).filter(x => x !== m.screen) };
    });
  }

  /**
   * What an approval of the design would add now: the document head (when it is not the approved version) and the
   * screens whose current version is not in the latest set. `any` false = nothing new to approve.
   */
  pending(documentId: string) {
    const d = this.designDoc(documentId);
    const screens = this.overview(documentId).filter(s => s.state !== 'approved');
    const head = d.headVersionId ? this.artifacts.version(d.headVersionId) : undefined;
    const document = !!head && d.headVersionId !== d.approvedVersionId;
    return { document, head: head ? { id: head.id, number: head.number, createdAt: head.createdAt } : null, screens, any: document || screens.length > 0 };
  }

  /**
   * The owner approves the design: the document's head version and the screens current now, as one approval set. The
   * caller passes what it showed the owner (the head version and each screen's version); anything that changed since is
   * refused, so the owner never approves something they did not see.
   */
  approveDesign(documentId: string, expected: { versionId: string; screens: { screen: string; version: number }[] }): ApprovalSet {
    return tx(this.db, () => {
      const d = this.designDoc(documentId);
      if (!d.headVersionId || expected.versionId !== d.headVersionId) throw new MockupError('The design document changed while you were reviewing. Review the latest version, then approve again.', 409);
      const current = this.current(documentId);
      const same = current.length === expected.screens.length && current.every(m => expected.screens.some(x => x.screen === m.screen && x.version === m.version));
      if (!same) throw new MockupError('The screens changed while you were reviewing. Review the latest versions, then approve again.', 409);
      if (!this.pending(documentId).any) throw new MockupError('Nothing new to approve: the document and every screen are already approved.', 409);
      // A new document version goes through the documents' own approval (its hook makes the set); otherwise only the set.
      if (d.approvedVersionId !== d.headVersionId) { this.artifacts.approveVersion(d.headVersionId); return this.latestSet(documentId)!; }
      return this.snapshot(d.headVersionId, documentId);
    });
  }
}

export type ScreenState = 'approved' | 'changed' | 'new';
export interface ApprovalSet { id: string; documentId: string; versionId: string; number: number; createdAt: string; screens: MockupInfo[] }

/** The screens a page links to: its data-screen attribute values that are screen slugs, in order, once each. */
export function screenLinks(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/\bdata-screen\s*=\s*["']([^"']*)["']/gi)) if (SCREEN_SLUG.test(m[1]) && !out.includes(m[1])) out.push(m[1]);
  return out;
}

// ------------------------------------------------------------------------------------------------ the preview frame

/**
 * The policy a mockup page is served with (its own response, so it does not inherit the app's): no network at all, inline
 * style and script only (the designer's interactions), data: media, and forced into a sandbox with an opaque origin even
 * if opened outside the app's iframe. Only the app's own pages may frame it.
 */
export const MOCKUP_FRAME_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; "
  + "form-action 'none'; base-uri 'none'; frame-ancestors 'self'; sandbox allow-scripts";
export const MOCKUP_NAVIGATE_TYPE = 'al-mockup-navigate';
/** Turns clicks on [data-screen] into a message to the app (the page cannot navigate the app itself). */
const NAV_SCRIPT = `<script>(function(){document.addEventListener('click',function(e){var t=e.target;while(t&&t.nodeType===1&&!t.hasAttribute('data-screen'))t=t.parentElement;if(!t||t.nodeType!==1)return;e.preventDefault();parent.postMessage({type:'${MOCKUP_NAVIGATE_TYPE}',screen:String(t.getAttribute('data-screen'))},'*');},true);})();</script>`;

/** The page as served: the navigation script placed first in <head> (before anything the page declares). */
export function renderMockupPage(html: string): string {
  const head = `<meta charset="utf-8">${NAV_SCRIPT}`;
  const headOpen = /<head(\s[^>]*)?>/i.exec(html);
  if (headOpen) return html.slice(0, headOpen.index + headOpen[0].length) + head + html.slice(headOpen.index + headOpen[0].length);
  const htmlOpen = /<html(\s[^>]*)?>/i.exec(html);
  if (htmlOpen) return html.slice(0, htmlOpen.index + htmlOpen[0].length) + `<head>${head}</head>` + html.slice(htmlOpen.index + htmlOpen[0].length);
  return `<!doctype html><html><head>${head}</head><body>${html}</body></html>`;
}

/** How long a preview link works (it is issued to the app's page right before it loads the frame). */
export const FRAME_TTL_MS = 10 * 60_000;

/**
 * Short-lived, unguessable links for the preview iframe. An iframe navigation cannot carry the app's API token, so the
 * app's page asks (with its token) for a link to one mockup version; the link works for that version only, for a few minutes.
 */
export class MockupFrames {
  private readonly links = new Map<string, { mockupId: string; expires: number }>();
  private readonly mockups: Mockups;
  constructor(mockups: Mockups) { this.mockups = mockups; }
  issue(mockupId: string, now = Date.now()): string {
    if (!this.mockups.get(mockupId)) throw new MockupError('mockup not found', 404);
    for (const [k, v] of this.links) if (v.expires < now) this.links.delete(k);
    const ticket = randomBytes(24).toString('base64url');
    this.links.set(ticket, { mockupId, expires: now + FRAME_TTL_MS });
    return ticket;
  }
  /** The page for a valid link, or undefined. */
  page(ticket: string, now = Date.now()): string | undefined {
    const l = this.links.get(ticket);
    if (!l || l.expires < now) return undefined;
    const m = this.mockups.get(l.mockupId);
    return m ? renderMockupPage(m.html) : undefined;
  }
}
