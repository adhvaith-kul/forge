import { useEffect, type RefObject } from 'react';

/** The comment editor that has (or is to get) the keyboard. The viewer may unmount and mount it again meanwhile. */
let wanted: { key: string; opened: boolean } | null = null;
/** Editors on screen: how to give each the keyboard. */
const mounted = new Map<string, () => void>();

/** Someone opened this editor: it gets the keyboard, and comes into view. `key` is unique over every task. */
export function openEditor(key: string): void {
  wanted = { key, opened: true };
  mounted.get(key)?.();
}

export function closeEditor(key: string): void {
  if (wanted?.key === key) wanted = null;
}

/**
 * Gives an editor the keyboard when it is opened, or when it is mounted again and nothing else has it. `reveal` brings
 * an opened one into view. The result goes on the textarea.
 */
export function useEditorFocus(key: string, ref: RefObject<HTMLTextAreaElement | null>, reveal: (el: HTMLElement) => void) {
  useEffect(() => {
    let frame = 0;
    const take = () => {
      const el = ref.current;
      const turn = wanted?.key === key ? wanted : null;
      if (!turn || !el || (!turn.opened && document.activeElement !== document.body)) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        el.focus({ preventScroll: true });
        el.setSelectionRange(el.value.length, el.value.length);
        if (turn.opened) reveal(el);
      });
    };
    mounted.set(key, take);
    take();
    return () => {
      cancelAnimationFrame(frame);
      if (mounted.get(key) === take) mounted.delete(key);
    };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return {
    onFocus: () => {
      wanted = { key, opened: false };
    },
    onBlur: () => closeEditor(key),
  };
}
