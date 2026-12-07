/** Orders overlapping loads of the same thing: a response older than one already applied is dropped. Pure. */
export class LoadOrder {
  private issued = 0;
  private applied = 0;

  begin(): number {
    this.issued += 1;
    return this.issued;
  }

  accept(seq: number): boolean {
    if (seq < this.applied) return false;
    this.applied = seq;
    return true;
  }

  /** What was loaded so far is outdated by a change made here: every load begun before this is dropped. */
  supersede(): void {
    this.issued += 1;
    this.applied = this.issued;
  }
}

/** One load of a project's data. */
export interface LoadTicket {
  readonly activation: number;
  readonly seq: number;
}

/**
 * Decides which loads may still change what is shown. Each time a project becomes active is its own activation,
 * so a load started in an earlier visit to the same project is dropped too. Pure.
 */
export class LoadGuard {
  private projectId: string | null = null;
  private activation = 0;
  private readonly order = new LoadOrder();

  activate(projectId: string | null): void {
    this.projectId = projectId;
    this.activation += 1;
  }

  /** Starts a load, or null when `projectId` is not the active project. */
  begin(projectId: string): LoadTicket | null {
    if (projectId !== this.projectId) return null;
    return { activation: this.activation, seq: this.order.begin() };
  }

  /** The load's project visit is still the current one (its error may be shown). */
  isCurrent(ticket: LoadTicket): boolean {
    return ticket.activation === this.activation;
  }

  /** The load's response may be applied: same visit, and no newer response was applied already. */
  accept(ticket: LoadTicket): boolean {
    return this.isCurrent(ticket) && this.order.accept(ticket.seq);
  }
}
