// A model as the owner reads it: the catalog's display name, the exact id in the tooltip (modelNames.ts). Until the
// catalog has loaded, or when it has no name for the id, the id itself (and no tooltip repeating it).
import { useModelName } from '../catalogs.ts';

export function ModelName({ provider, id, tip }: { provider: string; id: string; /** Tooltip text before the id. */ tip?: string }) {
  const name = useModelName(provider, id);
  const text = tip ? `${tip}: ${id}` : name !== id ? id : undefined;
  return <span data-tip={text}>{name}</span>;
}
