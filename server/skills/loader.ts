// Agent Skills (https://agentskills.io) loader with progressive disclosure:
// the catalog (name + description) is always available; a skill's body loads only when activated.
import fs from 'node:fs';
import path from 'node:path';
import type { AppTool } from '../core/tools.ts';
import { arg, label } from '../core/toolLabel.ts';
import { untrusted } from '../core/tools.ts';

export interface Skill {
  name: string;
  description: string;
  dir: string;
  body: string;
  metadata: Record<string, string>;
  resources: string[];      // relative paths of bundled files (not read until requested)
  origin: 'builtin' | 'user';
}

const NAME_RE = /^[a-z0-9](?:[a-z0-9]|-(?!-)){0,62}[a-z0-9]?$/;

/** Lenient frontmatter parser for the SKILL.md subset: scalars, quoted strings, folded/literal blocks, one-level maps. */
export function parseFrontmatter(src: string): { data: Record<string, unknown>; body: string } {
  const m = src.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { data: {}, body: src };
  const data: Record<string, unknown> = {};
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    const [, key, rawVal] = kv;
    let val = rawVal.trim();
    if (val === '' || val === '|' || val === '>' || val === '|-' || val === '>-') {
      const block: string[] = [];
      const map: Record<string, string> = {};
      let isMap = val === '';
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || lines[i + 1].trim() === '')) {
        const l = lines[++i];
        const sub = l.match(/^\s+([A-Za-z0-9_.-]+):\s*(.*)$/);
        if (isMap && sub) map[sub[1]] = unquote(sub[2].trim());
        else { isMap = false; block.push(l.trim()); }
      }
      data[key] = isMap && Object.keys(map).length ? map : (val.startsWith('|') ? block.join('\n') : block.join(' ')).trim();
      continue;
    }
    data[key] = unquote(val);
  }
  return { data, body: m[2] };
}

function unquote(v: string) {
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) return v.slice(1, -1);
  return v;
}

export function loadSkills(dirs: { path: string; origin: Skill['origin'] }[]): { skills: Skill[]; warnings: string[] } {
  const skills = new Map<string, Skill>();
  const warnings: string[] = [];
  for (const { path: root, origin } of dirs) {
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(root, entry.name);
      const file = path.join(dir, 'SKILL.md');
      if (!fs.existsSync(file)) continue;
      try {
        const { data, body } = parseFrontmatter(fs.readFileSync(file, 'utf8'));
        const name = String(data.name ?? entry.name);
        const description = String(data.description ?? '').trim();
        if (!NAME_RE.test(name)) { warnings.push(`${file}: invalid name "${name}"`); continue; }
        if (name !== entry.name) warnings.push(`${file}: name "${name}" does not match its directory`);
        if (!description) { warnings.push(`${file}: missing description`); continue; }
        const resources = listFiles(dir).filter(f => f !== 'SKILL.md');
        // Later dirs (user) override earlier ones (builtin) with the same name.
        skills.set(name, { name, description: description.slice(0, 1024), dir, body: body.trim(),
          metadata: (typeof data.metadata === 'object' ? data.metadata : {}) as Record<string, string>, resources, origin });
      } catch (e) {
        warnings.push(`${file}: ${(e as Error).message}`);
      }
    }
  }
  return { skills: [...skills.values()].sort((a, b) => a.name.localeCompare(b.name)), warnings };
}

function listFiles(dir: string, base = ''): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(dir, base), { withFileTypes: true })) {
    const rel = path.join(base, e.name);
    if (e.isDirectory()) out.push(...listFiles(dir, rel));
    else if (e.isFile()) out.push(rel);
  }
  return out.slice(0, 200);
}

export function skillContent(s: Skill): string {
  const res = s.resources.length ? `\n\nBundled resources (read with read_skill_resource if needed):\n${s.resources.map(r => `- ${r}`).join('\n')}` : '';
  return `<skill_content name="${s.name}">\n${s.body}${res}\n</skill_content>`;
}

/** Owner-explicit activation: `/skill-name` at the start of a line in the owner's message. */
export function explicitSkills(text: string, skills: Skill[]): Skill[] {
  const names = new Set([...text.matchAll(/(?:^|\s)\/([a-z0-9-]+)\b/g)].map(m => m[1]));
  return skills.filter(s => names.has(s.name));
}

export function skillTools(getSkills: () => Skill[]): AppTool[] {
  const catalog = () => getSkills().map(s => `- ${s.name}: ${s.description}`).join('\n');
  return [
    {
      get spec() {
        const skills = getSkills();
        return {
          name: 'activate_skill',
          description: `Load a reusable workflow ("skill") with detailed instructions. Activate one when the task matches its description.\nAvailable skills:\n${catalog() || '(none)'}`,
          parameters: { type: 'object', properties: { name: { type: 'string', enum: skills.map(s => s.name) } }, required: ['name'], additionalProperties: false },
        };
      },
      run(a) {
        const s = getSkills().find(x => x.name === a.name);
        return s ? skillContent(s) : `Unknown skill "${a.name}".`;
      },
      describe: a => label('load', { noun: 'skill', object: arg(a.name), mono: true }),
    },
    {
      spec: {
        name: 'read_skill_resource',
        description: 'Read a file bundled with an activated skill (listed under "Bundled resources").',
        parameters: { type: 'object', properties: { name: { type: 'string' }, path: { type: 'string' } }, required: ['name', 'path'], additionalProperties: false },
      },
      run(a) {
        const s = getSkills().find(x => x.name === a.name);
        if (!s) return `Unknown skill "${a.name}".`;
        const rel = String(a.path ?? '');
        if (!s.resources.includes(path.normalize(rel))) return `No resource "${rel}" in skill ${s.name}.`;
        const full = path.join(s.dir, path.normalize(rel));
        const text = fs.readFileSync(full, 'utf8');
        return untrusted('skill-resource', text.length > 20_000 ? `${text.slice(0, 20_000)}\n…(truncated)` : text);
      },
      describe: a => label('read', { object: arg(a.path), mono: true, detail: arg(a.name) && `from skill ${arg(a.name)}` }),
    },
  ];
}
