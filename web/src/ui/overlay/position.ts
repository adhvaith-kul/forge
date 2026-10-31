// Pure placement maths for anchored overlays (no DOM). docs/DESIGN.md → Overlays.
// A panel is placed on one side of its trigger, aligned to one of its edges (or centred), flipped to the opposite side
// when it doesn't fit there and the opposite side has more room, then shifted to stay `margin` px inside the viewport.

export type Side = 'top' | 'bottom' | 'left' | 'right';
export type Align = 'start' | 'center' | 'end';
export type Placement = `${Side}-${Align}`;

export interface Rect { top: number; left: number; right: number; bottom: number; width: number; height: number }
export interface Size { width: number; height: number }

export interface Position {
  top: number;
  left: number;
  /** Placement actually used (after a flip). */
  placement: Placement;
  /** Height available on the chosen side; the panel scrolls inside it. */
  maxHeight: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(v, Math.max(lo, hi)));

export function computePosition(trigger: Rect, panel: Size, viewport: Size, placement: Placement, gap = 6, margin = 8): Position {
  let [side, align] = placement.split('-') as [Side, Align];

  if (side === 'top' || side === 'bottom') {
    const below = viewport.height - trigger.bottom - gap - margin;
    const above = trigger.top - gap - margin;
    if (side === 'bottom' && panel.height > below && above > below) side = 'top';
    else if (side === 'top' && panel.height > above && below > above) side = 'bottom';
    const maxHeight = Math.max(0, side === 'bottom' ? below : above);
    const height = Math.min(panel.height, maxHeight);
    const top = side === 'bottom' ? trigger.bottom + gap : trigger.top - gap - height;
    const ideal = align === 'start' ? trigger.left : align === 'end' ? trigger.right - panel.width
      : trigger.left + trigger.width / 2 - panel.width / 2;
    const left = clamp(ideal, margin, viewport.width - margin - panel.width);
    return { top, left, placement: `${side}-${align}`, maxHeight };
  }

  const toRight = viewport.width - trigger.right - gap - margin;
  const toLeft = trigger.left - gap - margin;
  if (side === 'right' && panel.width > toRight && toLeft > toRight) side = 'left';
  else if (side === 'left' && panel.width > toLeft && toRight > toLeft) side = 'right';
  const left = side === 'right' ? trigger.right + gap : trigger.left - gap - panel.width;
  const maxHeight = Math.max(0, viewport.height - 2 * margin);
  const height = Math.min(panel.height, maxHeight);
  const ideal = align === 'start' ? trigger.top : align === 'end' ? trigger.bottom - height
    : trigger.top + trigger.height / 2 - height / 2;
  const top = clamp(ideal, margin, viewport.height - margin - height);
  return { top, left: clamp(left, margin, viewport.width - margin - panel.width), placement: `${side}-${align}`, maxHeight };
}

/** Build a Rect from a DOMRect-like object. */
export const rectOf = (r: { top: number; left: number; right: number; bottom: number; width: number; height: number }): Rect =>
  ({ top: r.top, left: r.left, right: r.right, bottom: r.bottom, width: r.width, height: r.height });

/**
 * Tooltip placement (docs/DESIGN.md → Alignment): below the control, aligned to its start edge when the control's
 * centre is in the left half of the viewport and to its end edge in the right half, so a tip grows into the room
 * and lines up with its control instead of hanging centred off either side.
 */
export function tipPlacement(trigger: Rect, viewportWidth: number): Placement {
  return trigger.left + trigger.width / 2 < viewportWidth / 2 ? 'bottom-start' : 'bottom-end';
}
