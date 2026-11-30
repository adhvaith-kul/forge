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
  private issued = 0;
  private applied = 0;

  activate(projectId: string | null): void {
    this.projectId = projectId;
    this.activation += 1;
  }

  /** Starts a load, or null when `projectId` is not the active project. */
  begin(projectId: string): LoadTicket | null {
    if (projectId !== this.projectId) return null;
    this.issued += 1;
    return { activation: this.activation, seq: this.issued };
  }

  /** The load's project visit is still the current one (its error may be shown). */
  isCurrent(ticket: LoadTicket): boolean {
    return ticket.activation === this.activation;
  }

  /** The load's response may be applied: same visit, and no newer response was applied already. */
  accept(ticket: LoadTicket): boolean {
    if (!this.isCurrent(ticket) || ticket.seq < this.applied) return false;
    this.applied = ticket.seq;
    return true;
  }
}
