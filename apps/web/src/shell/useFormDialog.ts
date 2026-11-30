import { useCallback, useRef, useState } from 'react';

/** One opening of a creation form. */
export interface FormSession {
  /** Remounts the form, so every opening starts empty and an earlier submit cannot touch it. */
  seq: number;
  /** The project that was active when the form opened (null: none); the form creates there whatever is active by then. */
  projectId: string | null;
}

/** Opens a creation form bound to a project, and tells whether a given opening is still on screen. */
export function useFormDialog() {
  const [state, setState] = useState<{ session: FormSession; open: boolean } | null>(null);
  const current = useRef<FormSession | null>(null);
  const seq = useRef(0);

  const show = useCallback((projectId: string | null) => {
    const session = { seq: ++seq.current, projectId };
    current.current = session;
    setState({ session, open: true });
  }, []);

  /** Closes this opening (a later one stays). */
  const close = useCallback((session: FormSession) => {
    if (current.current !== session) return;
    current.current = null;
    setState({ session, open: false });
  }, []);

  /** The user has not closed this opening: its result may navigate. */
  const isOpen = useCallback((session: FormSession) => current.current === session, []);

  return { state, show, close, isOpen };
}
