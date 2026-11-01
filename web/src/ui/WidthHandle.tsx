// WidthHandle: a vertical separator on a column's right edge that sets the column's width in px (the sidebar). Drag it,
// use ← → (Shift for bigger steps), Home/End for the limits, double-click for the default. While dragging, `onDrag`
// gets each width (to set it on the layout directly, without re-rendering the page); `onChange` gets the final width.
import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { cx } from './Button.tsx';

export interface WidthHandleProps {
  value: number;
  min: number;
  max: number;
  /** The default width (double-click). */
  initial: number;
  /** Accessible name, e.g. "Resize the sidebar". */
  label: string;
  className?: string;
  /** Each width while dragging (already within min–max). */
  onDrag?: (w: number) => void;
  /** The chosen width: at the end of a drag, or from the keyboard or a double-click. */
  onChange: (w: number) => void;
  onDragState?: (dragging: boolean) => void;
}

const clamp = (w: number, min: number, max: number) => Math.min(max, Math.max(min, Math.round(w)));

export function WidthHandle({ value, min, max, initial, label, className, onDrag, onChange, onDragState }: WidthHandleProps) {
  const start = useRef<{ x: number; w: number } | null>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    start.current = { x: e.clientX, w: value };
    setDrag(value);
    onDragState?.(true);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!start.current) return;
    const next = clamp(start.current.w + e.clientX - start.current.x, min, max);
    onDrag?.(next);
    setDrag(next);
  };
  const onPointerUp = () => {
    if (!start.current) return;
    start.current = null;
    onDragState?.(false);
    if (drag !== null) onChange(drag);
    setDrag(null);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 32 : 8;
    const next = e.key === 'ArrowRight' ? value + step : e.key === 'ArrowLeft' ? value - step
      : e.key === 'Home' ? min : e.key === 'End' ? max : null;
    if (next === null) return;
    e.preventDefault();
    onChange(clamp(next, min, max));
  };
  const shown = drag ?? value;
  return (
    <div className={cx(className, drag !== null && 'is-dragging')} role="separator" aria-orientation="vertical" aria-label={label}
      aria-valuemin={min} aria-valuemax={max} aria-valuenow={shown} aria-valuetext={`${shown} pixels wide`} tabIndex={0}
      data-tip="Drag to resize · ← → with the keyboard · double-click to reset"
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}
      onDoubleClick={() => onChange(initial)} onKeyDown={onKeyDown} />
  );
}
