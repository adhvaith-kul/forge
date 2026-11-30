import { plainText, readBlueprintFile, readRepoBlueprintFiles, removeStaleBlueprintTemps, stageBlueprintFile, type StagedBlueprintFile } from '#git';
import { InvariantError, assert, blueprintFileKey, blueprintFileOf, isSingleDocKind, type BlueprintDoc, type BlueprintKind, type Project } from '#shared';
import type { Store } from '#store';
import fs from 'node:fs';

export interface SaveBlueprintInput {
  projectId: string;
  initiativeId?: string | null;
  kind: BlueprintKind;
  slug: string;
  title: string;
  content: string;
  summary?: string;
  authorId?: string;
  approve?: boolean;
  /** What the author knows: the version the content was made from, or that there is no such doc yet. Absent: not checked. */
  base?: number | 'new';
}

export interface BlueprintWriterDeps {
  store: Store;
  onUpdated?: (projectId: string, docId: string) => void;
  /** An approved file that could not be written yet, and why. */
  log?: (message: string) => void;
}

/** What a unit of work leaves to do once it is committed. */
interface Unit {
  files: Array<{ docId: string; version: number; file: StagedBlueprintFile }>;
  events: Array<() => void>;
}

function reason(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return err instanceof InvariantError ? message.replace(`[Invariant:${err.code}] `, '') : message;
}

function failureOf(work: () => void): unknown {
  try {
    work();
    return null;
  } catch (err) {
    return err;
  }
}

/**
 * The only writer of Blueprint content, in SQLite and in the repo (`.assembly-line/`).
 *
 * A change is one unit of work: every check is made and every file staged next to its target inside the SQLite
 * transaction, which also records the files still to be put in place (the outbox). Only then do files change and
 * events go out. Whatever happens in between, a file never holds text that is not approved, and an approved file
 * that is missing is written from SQLite at the next start or Import ({@link recover}, {@link importRepo}).
 */
export class BlueprintWriter {
  private readonly store: Store;
  private readonly onUpdated: (projectId: string, docId: string) => void;
  private readonly log: (message: string) => void;
  private current: Unit | null = null;

  constructor(deps: BlueprintWriterDeps) {
    this.store = deps.store;
    this.onUpdated = deps.onUpdated ?? (() => {});
    this.log = deps.log ?? ((message) => console.error(message));
  }

  /** Runs a synchronous change as one unit. A unit inside another one belongs to it, but can fail on its own. */
  unit<T>(work: () => T): T {
    const outer = this.current;
    // Files move when the outermost unit commits, so that commit must be its own.
    assert(outer !== null || !this.store.db.isTransaction, 'BLUEPRINT_UNIT_NESTED', 'A Blueprint unit cannot start inside another transaction');
    const unit: Unit = { files: [], events: [] };
    this.current = unit;
    let result: T;
    try {
      result = this.store.transaction(work);
    } catch (err) {
      for (const { file } of unit.files) this.discard(file);
      throw err;
    } finally {
      this.current = outer;
    }
    if (outer) {
      outer.files.push(...unit.files);
      outer.events.push(...unit.events);
    } else {
      this.putAll(unit.files);
      for (const publish of unit.events) publish();
    }
    return result;
  }

  /** Publishes an event once the running unit is committed (now, when none is running). */
  afterCommit(publish: () => void): void {
    if (this.current) this.current.events.push(publish);
    else publish();
  }

  /** Saves a doc. Approving it, or saving one of the kinds that are approved by saving, also writes its repo file. */
  save({ base, ...input }: SaveBlueprintInput): BlueprintDoc {
    const project = this.requireProject(input.projectId);
    // The kinds a project has one of are written straight to git on save, so saving them IS the human's approval.
    const approve = input.approve === true || isSingleDocKind(input.kind);
    return this.unit(() => {
      const current = base === undefined ? undefined : this.store.getBlueprintDocBySlug(input.projectId, input.kind, input.slug);
      assert(base !== 'new' || !current, 'DOC_EXISTS', `There already is a ${input.kind} document "${input.slug}"`);
      if (typeof base === 'number') {
        assert(current, 'DOC_CHANGED', 'This document does not exist any more');
        assert(current.version === base, 'DOC_CHANGED', `This document changed to v${current.version} since you started editing v${base}`);
      }
      const doc = this.store.upsertBlueprintDoc({ ...input, approve, authorId: input.authorId ?? 'human:local' });
      return this.changed(project, doc, approve);
    });
  }

  /** Approves `version` when given (the version the approver saw), otherwise the current head. */
  approve(docId: string, version?: number): BlueprintDoc {
    return this.unit(() => {
      const doc = this.store.approveBlueprintDoc(docId, version);
      assert(doc, 'DOC_NOT_FOUND', `Blueprint doc ${docId} not found`);
      return this.changed(this.requireProject(doc.projectId), doc, true);
    });
  }

  /**
   * Brings the repo's Blueprint files in as approved versions. Approved files that are still to be written come
   * first; while one cannot be, its old text must not come back as approved, so nothing is imported. Where such a file
   * was changed in the repo, its text comes in as a version nobody approved, and what is approved is written.
   * A file goes into the doc that owns it, whatever that one is called, else into the one it is named like. `check` may
   * refuse a doc a file would change.
   */
  importRepo(projectId: string, check: (existing: BlueprintDoc) => void = () => {}): BlueprintDoc[] {
    const project = this.requireProject(projectId);
    removeStaleBlueprintTemps(project.repoPath, project.settings.blueprintDir);
    const kept = new Set<string>();
    const missing = this.replay(project, { check, kept });
    assert(missing.length === 0, 'BLUEPRINT_FILES_PENDING', `Nothing was imported: ${missing.join('; ')}`);
    const files = readRepoBlueprintFiles(project.repoPath, project.settings.blueprintDir);
    return this.unit(() => {
      const sources = new Map<string, string>();
      const target = new Map<string, BlueprintDoc>();
      for (const f of files) {
        const owner = this.store.getBlueprintDocByFile(projectId, blueprintFileOf(f)) ?? this.store.getBlueprintDocBySlug(projectId, f.kind, f.slug);
        if (owner) target.set(f.repoFilePath, owner);
        const one = owner?.id ?? blueprintFileKey(blueprintFileOf(f));
        assert(!sources.has(one), 'DOC_PATH_TAKEN', `Nothing was imported: ${sources.get(one)} and ${f.repoFilePath} are one document. Keep one of them.`);
        sources.set(one, f.repoFilePath);
        if (owner) check(owner);
      }
      return files.map((f) => {
        const owner = target.get(f.repoFilePath);
        // Its file was written just now.
        if (owner && kept.has(owner.id)) return owner;
        const doc = this.store.upsertBlueprintDoc({
          projectId,
          kind: f.kind,
          slug: owner?.slug ?? f.slug,
          title: f.title,
          content: f.content,
          summary: 'Imported from repository',
          authorId: 'system',
          approve: true,
          repoFilePath: f.repoFilePath,
        });
        // The file is where it came from, so there is none to write.
        return this.changed(project, doc, false);
      });
    });
  }

  /** Writes the project's outstanding files; refused while one of them cannot be. */
  writeFiles(projectId: string): void {
    const problems = this.replay(this.requireProject(projectId));
    assert(problems.length === 0, 'BLUEPRINT_FILES_PENDING', problems.join('; '));
  }

  /** At server start: finishes what a stopped process had committed, and removes what it had only staged. */
  recover(): void {
    for (const project of this.store.listProjects()) {
      try {
        removeStaleBlueprintTemps(project.repoPath, project.settings.blueprintDir);
      } catch (err) {
        this.log(`Blueprint: could not look for temporary files of "${project.name}": ${reason(err)}`);
      }
      for (const problem of this.replay(project)) this.log(`Blueprint: ${problem}`);
    }
  }

  /**
   * Announces a changed doc and, when its approved version is new, records that its file is to be written and stages
   * it. With the repo directory missing (an unmounted disk) the approval is kept, and the file waits for it.
   */
  private changed(project: Project, doc: BlueprintDoc, approved: boolean): BlueprintDoc {
    this.afterCommit(() => this.onUpdated(project.id, doc.id));
    if (!approved) return doc;
    this.store.queueBlueprintFile(doc.id, doc.approvedVersion!);
    const staged = this.stage(project, doc.id);
    if (staged === null) return doc;
    this.current!.files.push(staged);
    return doc.repoFilePath === staged.file.path ? doc : this.store.setBlueprintRepoFilePath(doc.id, staged.file.path)!;
  }

  /** Stages exactly the approved snapshot; null when the repo directory is missing. */
  private stage(project: Project, docId: string): Unit['files'][number] | null {
    const approved = this.store.getApprovedBlueprintContent(docId);
    assert(approved, 'DOC_NOT_APPROVED', `Blueprint doc ${docId} has no approved version`);
    const { doc, version, content } = approved;
    if (fs.statSync(project.repoPath, { throwIfNoEntry: false }) === undefined) return null;
    const isKnown = (text: string) => this.store.hasBlueprintText(docId, (stored) => plainText(stored) === text);
    return { docId, version, file: stageBlueprintFile(project.repoPath, project.settings.blueprintDir, { ...doc, version, content }, isKnown) };
  }

  /** Puts committed files in place. One that cannot be keeps its outbox row; the change itself is kept either way. */
  private putAll(files: Unit['files']): void {
    // A doc staged more than once in a unit has only its last text left to write.
    const last = new Map(files.map((f) => [f.docId, f]));
    for (const staged of files) {
      if (last.get(staged.docId) !== staged) {
        this.discard(staged.file);
        continue;
      }
      try {
        staged.file.put();
        this.store.unqueueBlueprintFile(staged.docId, staged.version);
      } catch (err) {
        this.discard(staged.file);
        this.log(`Blueprint: ${staged.file.path} is approved but could not be written: ${reason(err)}`);
      }
    }
  }

  /**
   * Writes the project's outstanding files from their approved snapshots, and announces them. Returns why some cannot
   * be. For an Import, one that was changed in the repo is written once its text is kept (see `keepRepoText`).
   */
  private replay(project: Project, importing?: { check: (existing: BlueprintDoc) => void; kept: Set<string> }): string[] {
    assert(this.current === null, 'BLUEPRINT_UNIT_NESTED', 'Outstanding files cannot be written inside a unit');
    const problems: string[] = [];
    for (const row of this.store.listQueuedBlueprintFiles(project.id)) {
      const doc = this.store.getBlueprintDoc(row.docId)!;
      let failure = failureOf(() => this.writeQueued(project, row));
      if (importing && failure instanceof InvariantError && failure.code === 'BLUEPRINT_FILE_CHANGED') {
        importing.check(doc);
        failure = failureOf(() => {
          this.keepRepoText(project, doc);
          this.writeQueued(project, row);
        });
        importing.kept.add(doc.id);
      }
      if (failure !== null) problems.push(`${doc.repoFilePath ?? `${doc.kind} "${doc.slug}"`} is approved but could not be written: ${reason(failure)}`);
    }
    return problems;
  }

  private writeQueued(project: Project, { docId, version }: { docId: string; version: number }): void {
    const staged = this.stage(project, docId);
    assert(staged, 'REPO_MISSING', `the repo directory ${project.repoPath} does not exist`);
    try {
      staged.file.put();
    } catch (err) {
      this.discard(staged.file);
      throw err;
    }
    this.store.unqueueBlueprintFile(docId, version);
    this.store.setBlueprintRepoFilePath(docId, staged.file.path);
    this.onUpdated(project.id, docId);
  }

  /** What the repo says of a doc, as its newest version; what is approved stays what it was. */
  private keepRepoText(project: Project, doc: BlueprintDoc): void {
    const content = readBlueprintFile(project.repoPath, project.settings.blueprintDir, doc);
    if (content === null) return;
    const { projectId, kind, slug, title } = doc;
    this.unit(() => {
      const kept = this.store.upsertBlueprintDoc({ projectId, kind, slug, title, content, summary: 'Imported from repository', authorId: 'system' });
      return this.changed(project, kept, false);
    });
  }

  /** Best effort: what stays behind is removed as a stale temporary file. */
  private discard(file: StagedBlueprintFile): void {
    try {
      file.discard();
    } catch (err) {
      this.log(`Blueprint: could not remove the temporary file of ${file.path}: ${reason(err)}`);
    }
  }

  private requireProject(projectId: string): Project {
    const project = this.store.getProject(projectId);
    assert(project, 'PROJECT_NOT_FOUND', `Project ${projectId} not found`);
    return project;
  }
}
