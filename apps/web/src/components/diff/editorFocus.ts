/** The comment editor that has (or is to get) the keyboard. The viewer may unmount and mount it again meanwhile. */
let wanted: { id: string; opened: boolean } | null = null;

const id = (taskId: string, key: string) => `${taskId}\n${key}`;

export const editorFocus = {
  /** Someone opened this editor: it gets the keyboard, and comes into view. */
  open(taskId: string, key: string): void {
    wanted = { id: id(taskId, key), opened: true };
  },
  /** It has the keyboard. */
  has(taskId: string, key: string): void {
    wanted = { id: id(taskId, key), opened: false };
  },
  clear(taskId: string, key: string): void {
    if (wanted?.id === id(taskId, key)) wanted = null;
  },
  /** Null when it is not this editor's turn. */
  wants: (taskId: string, key: string): { opened: boolean } | null => (wanted?.id === id(taskId, key) ? wanted : null),
};
