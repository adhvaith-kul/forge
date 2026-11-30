/** A scroll container's geometry. */
export interface ScrollBox {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

/** Within this distance of the bottom the view follows new content. */
export const FOLLOW_PX = 80;

export function isNearBottom(box: ScrollBox): boolean {
  return box.scrollHeight - box.scrollTop - box.clientHeight <= FOLLOW_PX;
}

/**
 * Whether the view follows the bottom after a scroll. Content that grows under a following view also moves the
 * bottom away, so only an upward scroll stops it. Pure.
 */
export function followsAfterScroll(following: boolean, previousTop: number, box: ScrollBox): boolean {
  if (isNearBottom(box)) return true;
  return following && box.scrollTop >= previousTop;
}
