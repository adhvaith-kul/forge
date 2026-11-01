// Durable, versioned Markdown artifacts. Each room's document has one writer (its lead, see tools.ts documentWriter) who
// edits it directly; everyone else proposes section-level edits that the writer or the owner accepts or rejects. The owner
// approves versions. Every version is an immutable row.
import { createHash } from 'node:crypto';
import { newId, nowIso, type Db, tx } from '../db/index.ts';

export interface Artifact {
  id: string; projectId: string; groupId: string | null; discussionId: string | null; title: string; kind: string;
  headVersionId: string | null; approvedVersionId: string | null; createdAt: string; updatedAt: string;
}
export interface ArtifactVersion {
  id: string; artifactId: string; number: number; parentId: string | null; content: string; authorKind: 'owner' | 'agent';
  participantId: string | null; messageId: string | null; runId: string | null; status: 'draft' | 'approved'; note: string; createdAt: string;
}
export interface Proposal {
  id: string; artifactId: string; baseVersionId: string; sectionPath: string; baseHash: string; newText: string; rationale: string;
  participantId: string | null; messageId: string | null; runId: string | null; status: 'pending' | 'accepted' | 'rejected' | 'stale';
  resultVersionId: string | null; createdAt: string; resolvedAt: string | null;
  /** Who resolved it: the writer's participant id, or null for the owner (or not resolved yet). */
  resolvedBy: string | null;
  /** The reject reason, or why it went stale. */
  resolutionNote: string;
}
/** Who accepts or rejects a proposal: the document's writer (a participant, during its run) or the owner. */
export type Resolver = { kind: 'owner' } | { kind: 'writer'; participantId: string; runId: string | null };
export interface Section { path: string; level: number; title: string; start: number; end: number; text: string; hash: string }

/** Document kinds (explicit; approval gates check them): a product spec, a UI/UX design, a technical design, or anything else. */
export const DOC_KINDS = ['spec', 'design', 'tech', 'other'] as const;
export type DocKind = typeof DOC_KINDS[number];

export class ArtifactError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

type Row = Record<string, any>;
const mapA = (r: Row): Artifact => ({ id: r.id, projectId: r.project_id, groupId: r.group_id, discussionId: r.discussion_id, title: r.title,
  kind: r.kind, headVersionId: r.head_version_id, approvedVersionId: r.approved_version_id, createdAt: r.created_at, updatedAt: r.updated_at });
const mapV = (r: Row): ArtifactVersion => ({ id: r.id, artifactId: r.artifact_id, number: r.number, parentId: r.parent_id, content: r.content,
  authorKind: r.author_kind, participantId: r.participant_id, messageId: r.message_id, runId: r.run_id ?? null, status: r.status, note: r.note,
  createdAt: r.created_at });
const mapP = (r: Row): Proposal => ({ id: r.id, artifactId: r.artifact_id, baseVersionId: r.base_version_id, sectionPath: r.section_path,
  baseHash: r.base_hash, newText: r.new_text, rationale: r.rationale, participantId: r.participant_id, messageId: r.message_id, runId: r.run_id,
  status: r.status, resultVersionId: r.result_version_id, createdAt: r.created_at, resolvedAt: r.resolved_at,
  resolvedBy: r.resolved_by ?? null, resolutionNote: r.resolution_note ?? '' });

export const hashText = (s: string) => createHash('sha256').update(s.replace(/\r\n/g, '\n')).digest('hex').slice(0, 12);

/** Split Markdown into heading sections (ATX headings outside code fences). Each section runs to the next heading of the same or higher level. */
export function parseSections(md: string): Section[] {
  const lines = md.split('\n');
  const heads: { line: number; level: number; title: string; offset: number }[] = [];
  let offset = 0;
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const f = l.match(/^\s{0,3}(```|~~~)/);
    if (f) fence = fence ? (l.trimStart().startsWith(fence) ? null : fence) : f[1];
    else if (!fence) {
      const h = l.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
      if (h) heads.push({ line: i, level: h[1].length, title: h[2].trim(), offset });
    }
    offset += l.length + 1;
  }
  const total = md.length;
  const stack: { level: number; title: string }[] = [];
  const out: Section[] = [];
  heads.forEach((h, idx) => {
    while (stack.length && stack[stack.length - 1].level >= h.level) stack.pop();
    stack.push({ level: h.level, title: h.title });
    let end = total;
    for (let j = idx + 1; j < heads.length; j++) if (heads[j].level <= h.level) { end = heads[j].offset; break; }
    const text = md.slice(h.offset, end);
    out.push({ path: stack.map(s => s.title).join(' > '), level: h.level, title: h.title, start: h.offset, end, text, hash: hashText(text) });
  });
  return out;
}

export function findSection(md: string, path: string): Section | undefined {
  if (path === '') return { path: '', level: 0, title: '(whole document)', start: 0, end: md.length, text: md, hash: hashText(md) };
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').replace(/\s*>\s*/g, ' > ').trim();
  const secs = parseSections(md);
  const want = norm(path);
  return secs.find(s => norm(s.path) === want)
    ?? secs.find(s => norm(s.path).endsWith(` > ${want}`))
    ?? secs.find(s => norm(s.title) === want);
}

export function replaceSection(md: string, sec: Section, newText: string): string {
  let t = newText.replace(/\r\n/g, '\n');
  if (sec.end < md.length && !t.endsWith('\n')) t += '\n';
  if (sec.end < md.length && !t.endsWith('\n\n') && md.slice(sec.start, sec.end).endsWith('\n\n')) t += '\n';
  return md.slice(0, sec.start) + t + md.slice(sec.end);
}

export class Artifacts {
  readonly db: Db;
  /** Called inside the approval's transaction (e.g. the design stage binds the current mockup versions to it). */
  readonly onApproved: ((v: ArtifactVersion) => void)[] = [];
  constructor(db: Db) { this.db = db; }

  create(a: { projectId: string; groupId?: string | null; discussionId?: string | null; title: string; content: string; kind?: string;
    authorKind: 'owner' | 'agent'; participantId?: string | null; messageId?: string | null; runId?: string | null; note?: string }): { artifact: Artifact; version: ArtifactVersion } {
    if (a.kind !== undefined && !(DOC_KINDS as readonly string[]).includes(a.kind)) throw new ArtifactError(`kind must be one of ${DOC_KINDS.join(', ')}`);
    return tx(this.db, () => {
      const id = newId('art_'); const now = nowIso();
      this.db.prepare(`INSERT INTO artifacts (id, project_id, group_id, discussion_id, title, kind, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)`)
        .run(id, a.projectId, a.groupId ?? null, a.discussionId ?? null, a.title.trim() || 'Untitled', a.kind ?? 'spec', now, now);
      const version = this.addVersion(id, null, a.content, a.authorKind, a.participantId ?? null, a.messageId ?? null, a.note ?? 'Created', a.runId ?? null);
      return { artifact: this.get(id)!, version };
    });
  }

  private addVersion(artifactId: string, parentId: string | null, content: string, authorKind: 'owner' | 'agent',
    participantId: string | null, messageId: string | null, note: string, runId: string | null = null): ArtifactVersion {
    const n = (this.db.prepare('SELECT COALESCE(MAX(number),0)+1 n FROM artifact_versions WHERE artifact_id=?').get(artifactId) as Row).n;
    const id = newId('ver_'); const now = nowIso();
    this.db.prepare(`INSERT INTO artifact_versions (id, artifact_id, number, parent_id, content, author_kind, participant_id, message_id, note, created_at, run_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(id, artifactId, n, parentId, content, authorKind, participantId, messageId, note, now, runId);
    this.db.prepare('UPDATE artifacts SET head_version_id=?, updated_at=? WHERE id=?').run(id, now, artifactId);
    // Pending proposals against older versions may now be stale; they are re-checked when accepted.
    return this.version(id)!;
  }

  get(id: string) { const r = this.db.prepare('SELECT * FROM artifacts WHERE id=?').get(id); return r ? mapA(r) : undefined; }
  /** Project-wide artifacts plus those belonging to the given group (all groups when omitted). */
  list(projectId: string, opts: { groupId?: string } = {}) {
    if (!opts.groupId) return this.db.prepare('SELECT * FROM artifacts WHERE project_id=? ORDER BY updated_at DESC').all(projectId).map(mapA);
    return this.db.prepare(`SELECT * FROM artifacts WHERE project_id=? AND (group_id IS NULL OR group_id=?) ORDER BY updated_at DESC`)
      .all(projectId, opts.groupId).map(mapA);
  }
  /** Owner: change a document's kind (spec | design | other). Gates read it at the time of each status change. */
  setKind(id: string, kind: string) {
    if (!(DOC_KINDS as readonly string[]).includes(kind)) throw new ArtifactError(`kind must be one of ${DOC_KINDS.join(', ')}`);
    this.mustGet(id);
    this.db.prepare('UPDATE artifacts SET kind=?, updated_at=? WHERE id=?').run(kind, nowIso(), id);
    return this.get(id)!;
  }
  rename(id: string, title: string) {
    this.db.prepare('UPDATE artifacts SET title=?, updated_at=? WHERE id=?').run(title, nowIso(), id);
    return this.get(id)!;
  }
  version(id: string) { const r = this.db.prepare('SELECT * FROM artifact_versions WHERE id=?').get(id); return r ? mapV(r) : undefined; }
  versionByNumber(artifactId: string, n: number) {
    const r = this.db.prepare('SELECT * FROM artifact_versions WHERE artifact_id=? AND number=?').get(artifactId, n); return r ? mapV(r) : undefined;
  }
  versions(artifactId: string) {
    return this.db.prepare('SELECT * FROM artifact_versions WHERE artifact_id=? ORDER BY number DESC').all(artifactId).map(mapV);
  }
  head(artifactId: string) {
    const a = this.mustGet(artifactId);
    return this.version(a.headVersionId!)!;
  }
  /**
   * The living document a discussion works on. Rooms (docs/ARCHITECTURE.md §6.7) have one document across all their
   * chapters: the room's document of its stage's kind (spec, design, tech), else its oldest document. A discussion whose
   * group has no document falls back to a document created in the discussion itself.
   */
  forDiscussion(discussionId: string) {
    const r = this.db.prepare(`SELECT a.* FROM artifacts a JOIN discussions d ON d.group_id = a.group_id JOIN groups g ON g.id = d.group_id
      WHERE d.id = ? ORDER BY CASE WHEN a.kind = (CASE g.stage WHEN 'design' THEN 'design' WHEN 'plan' THEN 'tech' ELSE 'spec' END) THEN 0 ELSE 1 END,
      a.created_at LIMIT 1`).get(discussionId)
      ?? this.db.prepare('SELECT * FROM artifacts WHERE discussion_id=? ORDER BY created_at LIMIT 1').get(discussionId);
    return r ? mapA(r) : undefined;
  }
  versionsByRun(runId: string) {
    return this.db.prepare('SELECT * FROM artifact_versions WHERE run_id=? ORDER BY created_at, number').all(runId).map(mapV);
  }

  /**
   * Agent edit applied directly to the draft (owner approves versions later). The section must still match the
   * hash the agent read, so concurrent edits are never overwritten.
   */
  agentEdit(e: { artifactId: string; sectionPath: string; baseHash: string; newText: string; participantId: string | null;
    runId: string | null; summary?: string }): ArtifactVersion {
    return tx(this.db, () => {
      const head = this.head(e.artifactId);
      const sec = findSection(head.content, e.sectionPath);
      if (!sec) throw new ArtifactError(`Section "${e.sectionPath}" not found. Call read_document to see the current sections.`);
      if (sec.hash !== e.baseHash) {
        throw new ArtifactError(`Section "${sec.path || '(whole document)'}" changed since you read it (hash is now ${sec.hash}). Re-read it with read_document and edit again.`, 409);
      }
      if (!e.newText.trim()) throw new ArtifactError('new_markdown must not be empty.');
      const content = replaceSection(head.content, sec, e.newText);
      if (content === head.content) return head;
      return this.addVersion(e.artifactId, head.id, content, 'agent', e.participantId, null,
        e.summary?.trim() ? e.summary.trim().slice(0, 300) : `Edited "${sec.path || 'whole document'}"`, e.runId);
    });
  }

  approved(artifactId: string) {
    const a = this.mustGet(artifactId);
    return a.approvedVersionId ? this.version(a.approvedVersionId) : undefined;
  }

  /** Owner edit: creates a new draft version directly. Rejects edits based on an outdated version. */
  ownerEdit(artifactId: string, content: string, opts: { baseVersionId?: string; note?: string } = {}) {
    return tx(this.db, () => {
      const head = this.head(artifactId);
      if (opts.baseVersionId && opts.baseVersionId !== head.id) {
        throw new ArtifactError(`The document changed since you started editing (now v${head.number}). Reload and re-apply your edit.`, 409);
      }
      if (content === head.content) return head;
      return this.addVersion(artifactId, head.id, content, 'owner', null, null, opts.note ?? 'Edited by owner');
    });
  }

  propose(p: { artifactId: string; sectionPath: string; baseHash: string; newText: string; rationale?: string;
    participantId?: string | null; messageId?: string | null; runId?: string | null }): Proposal {
    const head = this.head(p.artifactId);
    const sec = findSection(head.content, p.sectionPath);
    if (!sec) throw new ArtifactError(`Section "${p.sectionPath}" not found. Call read_document to see the current sections.`);
    if (sec.hash !== p.baseHash) {
      throw new ArtifactError(`Section "${sec.path || '(whole document)'}" changed since you read it (hash is now ${sec.hash}). Re-read it with read_document and propose again.`, 409);
    }
    if (!p.newText.trim()) throw new ArtifactError('new_markdown must not be empty. To delete a section, explain that in your message instead.');
    const id = newId('prop_');
    this.db.prepare(`INSERT INTO artifact_proposals (id, artifact_id, base_version_id, section_path, base_hash, new_text, rationale, participant_id,
      message_id, run_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(id, p.artifactId, head.id, sec.path, p.baseHash, p.newText,
      p.rationale ?? '', p.participantId ?? null, p.messageId ?? null, p.runId ?? null, nowIso());
    return this.proposal(id)!;
  }

  proposal(id: string) { const r = this.db.prepare('SELECT * FROM artifact_proposals WHERE id=?').get(id); return r ? mapP(r) : undefined; }
  proposals(artifactId: string, status?: Proposal['status']) {
    const rows = this.db.prepare('SELECT * FROM artifact_proposals WHERE artifact_id=? ORDER BY created_at DESC').all(artifactId).map(mapP);
    return status ? rows.filter(p => p.status === status) : rows;
  }
  /** A participant's own proposals across the project's documents, newest first. */
  proposalsBy(participantId: string, limit = 5) {
    return this.db.prepare('SELECT * FROM artifact_proposals WHERE participant_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(participantId, limit).map(mapP);
  }
  /** Whether a pending proposal still applies: its section exists in the current head with the hash it was based on. */
  proposalApplies(p: Proposal): boolean {
    const sec = findSection(this.head(p.artifactId).content, p.sectionPath);
    return !!sec && sec.hash === p.baseHash;
  }

  /** Preview of the document with the proposal applied to the current head (for diff display). */
  previewProposal(id: string): { base: string; result: string; stale: boolean } {
    const p = this.mustProposal(id);
    const head = this.head(p.artifactId);
    const sec = findSection(head.content, p.sectionPath);
    if (!sec || sec.hash !== p.baseHash) return { base: head.content, result: head.content, stale: true };
    return { base: head.content, result: replaceSection(head.content, sec, p.newText), stale: false };
  }

  /**
   * Apply a pending proposal as a new draft version, attributed to whoever accepted it (the writer's run, or the owner),
   * crediting the proposer in the version note. If the section changed since the proposal's base, nothing is merged:
   * the proposal is marked stale and an ArtifactError (409, code 'stale') is thrown.
   */
  accept(id: string, opts: { editedText?: string; by?: Resolver; proposerName?: string } = {}): ArtifactVersion {
    const by: Resolver = opts.by ?? { kind: 'owner' };
    const resolvedBy = by.kind === 'writer' ? by.participantId : null;
    const stale = tx(this.db, () => {
      const p = this.mustProposal(id);
      if (p.status !== 'pending') throw new ArtifactError(`Proposal is already ${p.status}`, 409);
      if (this.proposalApplies(p)) return false;
      this.db.prepare(`UPDATE artifact_proposals SET status='stale', resolved_at=?, resolved_by=?, resolution_note=? WHERE id=?`)
        .run(nowIso(), resolvedBy, `Section "${p.sectionPath || 'whole document'}" changed after the proposal was made.`, id);
      return true;
    });
    if (stale) throw Object.assign(new ArtifactError('This section changed after the proposal was made, so it can no longer be applied automatically. It is now marked stale; the proposer must re-propose against the current text.', 409), { code: 'stale' });
    return tx(this.db, () => {
      const p = this.mustProposal(id);
      const head = this.head(p.artifactId);
      const sec = findSection(head.content, p.sectionPath)!;
      const content = replaceSection(head.content, sec, opts.editedText ?? p.newText);
      const from = opts.proposerName ? ` from ${opts.proposerName}` : '';
      const note = `Accepted proposal${from} for "${sec.path || 'whole document'}"${p.rationale ? `: ${p.rationale.slice(0, 200)}` : ''}`;
      const v = by.kind === 'writer'
        ? this.addVersion(p.artifactId, head.id, content, 'agent', by.participantId, null, note, by.runId)
        : this.addVersion(p.artifactId, head.id, content, 'owner', null, null, note);
      this.db.prepare(`UPDATE artifact_proposals SET status='accepted', result_version_id=?, resolved_at=?, resolved_by=? WHERE id=?`)
        .run(v.id, nowIso(), resolvedBy, id);
      return v;
    });
  }

  reject(id: string, opts: { reason?: string; by?: Resolver } = {}) {
    const p = this.mustProposal(id);
    if (p.status !== 'pending') throw new ArtifactError(`Proposal is already ${p.status}`, 409);
    const by = opts.by ?? { kind: 'owner' };
    this.db.prepare(`UPDATE artifact_proposals SET status='rejected', resolved_at=?, resolved_by=?, resolution_note=? WHERE id=?`)
      .run(nowIso(), by.kind === 'writer' ? by.participantId : null, (opts.reason ?? '').trim().slice(0, 1000), id);
    return this.proposal(id)!;
  }

  /** Only the owner calls this (via the API). Models have no tool for it. */
  approveVersion(versionId: string) {
    return tx(this.db, () => {
      const v = this.version(versionId);
      if (!v) throw new ArtifactError('Version not found', 404);
      this.db.prepare(`UPDATE artifact_versions SET status='approved' WHERE id=?`).run(v.id);
      this.db.prepare('UPDATE artifacts SET approved_version_id=?, updated_at=? WHERE id=?').run(v.id, nowIso(), v.artifactId);
      const approved = this.version(v.id)!;
      for (const h of this.onApproved) h(approved);
      return approved;
    });
  }

  /** Restore an older version as a new head version (history is never rewritten). */
  restore(versionId: string) {
    const v = this.version(versionId);
    if (!v) throw new ArtifactError('Version not found', 404);
    const head = this.head(v.artifactId);
    return this.addVersion(v.artifactId, head.id, v.content, 'owner', null, null, `Restored v${v.number}`);
  }

  /** Heading outline with hashes, used in briefings and by read_artifact. */
  outline(content: string) {
    return parseSections(content).map(s => `${'  '.repeat(s.level - 1)}- ${s.title}  [section: "${s.path}", hash: ${s.hash}]`).join('\n');
  }

  private mustGet(id: string) { const a = this.get(id); if (!a) throw new ArtifactError('Artifact not found', 404); return a; }
  private mustProposal(id: string) { const p = this.proposal(id); if (!p) throw new ArtifactError('Proposal not found', 404); return p; }
}
