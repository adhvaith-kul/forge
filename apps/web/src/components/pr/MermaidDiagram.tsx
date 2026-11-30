import { useEffect, useState } from 'react';
import mermaid from 'mermaid';
import { cn } from '../ui/index.ts';
import { useColorMode, type ColorMode } from '../useColorMode.ts';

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
