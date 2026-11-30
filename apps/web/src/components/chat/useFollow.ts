import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { followsAfterScroll, isNearBottom } from '../../shell/follow.ts';

/**
 * Keeps a scroll container at the bottom while its content grows, as long as the user is near the bottom.
 * A new `subject` starts at the bottom.
 */
export function useFollow(subject: string | null) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [following, setFollowing] = useState(true);
  const now = useRef({ following: true, top: 0, hold: false }).current;

  const set = useCallback(
    (value: boolean) => {
      now.following = value;
      setFollowing(value);
    },
    [now],
  );

  useLayoutEffect(() => {
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    now.hold = false;
    set(true);
    el.scrollTop = el.scrollHeight;
    now.top = el.scrollTop;
    const onScroll = () => {
      const next = followsAfterScroll(now.following, now.top, el);
      now.top = el.scrollTop;
      if (next !== now.following) set(next);
    };
    const sizes = new ResizeObserver(() => {
      if (now.hold) {
        now.hold = false;
        set(isNearBottom(el));
      } else if (now.following) el.scrollTop = el.scrollHeight;
    });
    sizes.observe(el);
    sizes.observe(content);
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      sizes.disconnect();
      el.removeEventListener('scroll', onScroll);
    };
  }, [subject, now, set]);

  return {
    scrollRef,
    contentRef,
    /** At (or following) the bottom. */
    following,
    scrollToBottom: useCallback(() => {
      const el = scrollRef.current;
      if (!el) return;
      set(true);
      el.scrollTop = el.scrollHeight;
    }, [set]),
    /** The user is about to resize something in place (a fold): keep what they look at still. */
    hold: useCallback(() => {
      now.hold = true;
    }, [now]),
  };
}
