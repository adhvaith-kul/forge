import { useEffect, useState } from 'react';
import mermaid from 'mermaid';
import { Boxes, ChevronRight, Database, FlaskConical, Layout, Plug, Settings2, Workflow, type LucideIcon } from 'lucide-react';
import type { Task } from '#shared';
import { FileIcon } from './BrandIcons.tsx';
import { EmptyState, cn, focusRing } from './ui/index.ts';

type ColorMode = 'dark' | 'light';
type DiffmapNode = NonNullable<Task['diffmap']>['nodes'][number];

function readMode(): ColorMode {
  return document.documentElement.dataset.mode === 'light' ? 'light' : 'dark';
}

/** Tracks the `data-mode` attribute that App toggles on <html>. */
export function useColorMode(): ColorMode {
  const [mode, setMode] = useState<ColorMode>(readMode);
  useEffect(() => {
    const observer = new MutationObserver(() => setMode(readMode()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-mode'] });
    setMode(readMode());
    return () => observer.disconnect();
  }, []);
  return mode;
}

const FONT = "'Geist Variable', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";

// Neutral obsidian / paper Mermaid palettes that match the app tokens.
const MERMAID_THEMES: Record<ColorMode, { theme: 'base'; themeVariables: Record<string, string> }> = {
  dark: {
    theme: 'base',
    themeVariables: {
      darkMode: 'true',
      fontFamily: FONT,
      fontSize: '13px',
      background: '#0a0a0b',
      mainBkg: '#18181b',
      primaryColor: '#18181b',
      primaryTextColor: '#ededee',
      primaryBorderColor: '#3f3f46',
      secondaryColor: '#141416',
      tertiaryColor: '#111113',
      nodeBorder: '#3f3f46',
      lineColor: '#71717a',
      textColor: '#a1a1aa',
      edgeLabelBackground: '#0a0a0b',
      clusterBkg: '#111113',
      clusterBorder: '#27272a',
    },
  },
  light: {
    theme: 'base',
    themeVariables: {
      darkMode: 'false',
      fontFamily: FONT,
      fontSize: '13px',
      background: '#ffffff',
      mainBkg: '#fafafa',
      primaryColor: '#fafafa',
      primaryTextColor: '#18181b',
      primaryBorderColor: '#d4d4d8',
      secondaryColor: '#f4f4f5',
      tertiaryColor: '#f8f8fa',
      nodeBorder: '#d4d4d8',
      lineColor: '#a1a1aa',
      textColor: '#52525b',
      edgeLabelBackground: '#ffffff',
      clusterBkg: '#f8f8fa',
      clusterBorder: '#e4e4e7',
    },
  },
};

let renderCounter = 0;
// Mermaid keeps global config, so renders are serialised to stop two diagrams
// (or a theme flip mid-render) from picking up each other's theme.
let renderQueue: Promise<unknown> = Promise.resolve();

function renderMermaid(chart: string, mode: ColorMode): Promise<string> {
  const run = async () => {
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', ...MERMAID_THEMES[mode] });
    const { svg } = await mermaid.render(`mmd_${++renderCounter}`, chart);
    return svg;
  };
  const result = renderQueue.then(run, run);
  renderQueue = result.catch(() => undefined);
  return result;
}

export function MermaidDiagram({ chart, className }: { chart: string; className?: string }) {
  const mode = useColorMode();
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    renderMermaid(chart, mode)
      .then((out) => {
        if (active) {
          setSvg(out);
          setError(null);
        }
      })
      .catch((err) => {
        if (active) setError((err as Error).message);
      });
    return () => {
      active = false;
    };
  }, [chart, mode]);

  if (error) {
    return (
      <div className="space-y-1.5">
        <div className="text-[11px] text-[var(--draft)]">Diagram couldn’t be drawn ({error.split('\n')[0]}). Showing its source.</div>
        <pre className="overflow-x-auto rounded-lg border border-[var(--line)] bg-[var(--surface)] p-3 font-mono text-xs">{chart}</pre>
      </div>
    );
  }
  return (
    <div
      role="img"
      aria-label="Architecture diagram of this change"
      aria-busy={svg === null}
      className={cn('mermaid-canvas min-h-24 overflow-x-auto', className)}
      // Mermaid runs with securityLevel 'strict', which sanitises the generated SVG.
      dangerouslySetInnerHTML={{ __html: svg ?? '' }}
    />
  );
}

const NODE_KIND: Record<DiffmapNode['kind'], { label: string; Icon: LucideIcon; color: string }> = {
  module: { label: 'Module', Icon: Boxes, color: 'var(--info)' },
  api: { label: 'API', Icon: Plug, color: 'var(--cyan)' },
  ui: { label: 'UI', Icon: Layout, color: 'var(--merged)' },
  data: { label: 'Data', Icon: Database, color: 'var(--draft)' },
  test: { label: 'Test', Icon: FlaskConical, color: 'var(--approved)' },
  config: { label: 'Config', Icon: Settings2, color: 'var(--ink-3)' },
};

/**
 * Diffmap tab: a full-width architecture diagram, then a flat split explorer
 * (components on the left, the files and line ranges each one touches on the right).
 */
export function DiffmapCanvas({ task, onOpenFile }: { task: Task; onOpenFile?: (path: string) => void }) {
  const diffmap = task.diffmap;
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(diffmap?.nodes[0]?.id ?? null);
  useEffect(() => setSelectedNodeId(diffmap?.nodes[0]?.id ?? null), [task.id, diffmap?.generatedAt]);

  if (!diffmap) {
    return (
      <EmptyState icon={<Workflow />} title="No Diffmap yet">
        The Diffmap is drawn after the worker finishes and the change is verified.
      </EmptyState>
    );
  }

  const selectedNode = diffmap.nodes.find((n) => n.id === selectedNodeId) ?? diffmap.nodes[0] ?? null;

  return (
    <div>
      <section className="border-b border-[var(--line)] px-6 py-8">
        <MermaidDiagram chart={diffmap.mermaidDiagram} />
      </section>

      <div className="grid grid-cols-1 md:grid-cols-[260px_minmax(0,1fr)]">
        <nav aria-label="Components" className="border-b border-[var(--line)] p-2 md:border-b-0 md:border-r">
          <div className="px-2.5 pb-1 pt-1.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--ink-3)]">
            Components
          </div>
          {diffmap.nodes.map((node) => {
            const meta = NODE_KIND[node.kind];
            const active = selectedNode?.id === node.id;
            return (
              <button
                key={node.id}
                type="button"
                onClick={() => setSelectedNodeId(node.id)}
                aria-current={active ? 'true' : undefined}
                className={cn(
                  'grid w-full grid-cols-[16px_minmax(0,1fr)] gap-x-2 rounded-md px-2.5 py-2 text-left text-xs transition-colors',
                  focusRing,
                  active ? 'bg-[var(--sel-bg)]' : 'hover:bg-[var(--surface-hover)]',
                )}
              >
                <meta.Icon className="mt-px size-3.5" style={{ color: meta.color }} aria-hidden />
                <span className="min-w-0">
                  <span className="block truncate font-medium text-[var(--ink)]">{node.title}</span>
                  <span className="mt-0.5 block text-[11px] text-[var(--ink-3)]">
                    {meta.label} · {node.files.length} file{node.files.length === 1 ? '' : 's'}
                  </span>
                </span>
              </button>
            );
          })}
        </nav>

        {selectedNode && (
          <div className="min-w-0 px-6 py-5">
            <h3 className="text-sm font-semibold text-[var(--ink)]">{selectedNode.title}</h3>
            <p className="mt-1 text-[13px] leading-relaxed text-[var(--ink-2)]">{selectedNode.summary}</p>
            <ul className="mt-4 divide-y divide-[var(--line)] border-y border-[var(--line)]">
              {selectedNode.files.map((f, idx) => {
                const range = f.startLine ? `L${f.startLine}${f.endLine ? `–${f.endLine}` : ''}` : null;
                return (
                  <li key={idx}>
                    <button
                      type="button"
                      onClick={() => onOpenFile?.(f.path)}
                      className={cn(
                        'group grid w-full grid-cols-[14px_minmax(0,1fr)_auto] items-start gap-x-2.5 py-2.5 text-left text-xs',
                        focusRing,
                      )}
                    >
                      <FileIcon path={f.path} className="mt-px" />
                      <span className="min-w-0">
                        <span className="block break-all font-mono text-[12px] text-[var(--ink)] group-hover:text-[var(--info)]">
                          {f.path}
                          {range && <span className="text-[var(--ink-3)]"> · {range}</span>}
                        </span>
                        <span className="mt-0.5 block text-[var(--ink-3)]">{f.reason}</span>
                      </span>
                      {onOpenFile && (
                        <ChevronRight className="mt-px size-3.5 text-[var(--ink-3)] opacity-0 transition-opacity group-hover:opacity-100" />
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}
