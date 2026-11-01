// Tooltips: any element with `data-tip="…"` gets one. Render <TooltipLayer /> once.
// Shown after 500ms of hover, or immediately when the element gets keyboard focus; hidden on leave, blur, Escape,
// scroll or any pointer press. One line in the small text size on an ink background, placed below (flips above),
// aligned to the control's start or end edge by which half of the viewport it is in (tipPlacement).
// Options on the element: `data-tip-placement` (a Placement), `data-tip-delay` (ms of hover before it shows), and a tip
// of several lines separated by "\n" (each line one row, cut with …; the conversation map's ticks use both).
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { computePosition, rectOf, tipPlacement, type Placement } from './position.ts';
import { lastInputWasKeyboard } from './layers.ts';

const DELAY = 500;

export function TooltipLayer() {
  const [tip, setTip] = useState<{ text: string; el: HTMLElement } | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => {
    const target = (n: EventTarget | null) => (n instanceof Element ? n.closest<HTMLElement>('[data-tip]') : null);
    const hide = () => { window.clearTimeout(timer.current); setTip(null); };
    const onOver = (e: PointerEvent) => {
      const el = target(e.target);
      if (!el || e.pointerType === 'touch') return;
      window.clearTimeout(timer.current);
      const delay = Number(el.dataset.tipDelay ?? DELAY);
      timer.current = window.setTimeout(() => { if (el.isConnected && el.dataset.tip) setTip({ text: el.dataset.tip, el }); }, Number.isFinite(delay) ? delay : DELAY);
    };
    const onOut = (e: PointerEvent) => {
      const el = target(e.target);
      if (el && !(e.relatedTarget instanceof Node && el.contains(e.relatedTarget))) hide();
    };
    const onFocus = (e: FocusEvent) => {
      const el = target(e.target);
      if (el && el === e.target && lastInputWasKeyboard() && el.dataset.tip) { window.clearTimeout(timer.current); setTip({ text: el.dataset.tip, el }); }
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') hide(); };
    document.addEventListener('pointerover', onOver);
    document.addEventListener('pointerout', onOut);
    document.addEventListener('focusin', onFocus);
    document.addEventListener('focusout', hide);
    document.addEventListener('pointerdown', hide, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', hide, true);
    return () => {
      window.clearTimeout(timer.current);
      document.removeEventListener('pointerover', onOver);
      document.removeEventListener('pointerout', onOut);
      document.removeEventListener('focusin', onFocus);
      document.removeEventListener('focusout', hide);
      document.removeEventListener('pointerdown', hide, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('scroll', hide, true);
    };
  }, []);

  useEffect(() => {
    if (!tip || !box.current) { setPos(null); return; }
    const b = box.current;
    const anchor = rectOf(tip.el.getBoundingClientRect());
    const placement = (tip.el.dataset.tipPlacement as Placement | undefined) ?? tipPlacement(anchor, window.innerWidth);
    const p = computePosition(anchor, { width: b.offsetWidth, height: b.offsetHeight },
      { width: window.innerWidth, height: window.innerHeight }, placement, 6);
    setPos({ top: p.top, left: p.left });
  }, [tip]);

  if (!tip) return null;
  return createPortal(
    <div ref={box} className="tooltip" role="tooltip" aria-hidden="true"
      style={pos ? { top: pos.top, left: pos.left } : { top: 0, left: 0, opacity: 0 }}>
      {tip.text.includes('\n') ? tip.text.split('\n').map((line, i) => <span key={i} className="tooltip-line">{line}</span>) : tip.text}
    </div>,
    document.body,
  );
}
