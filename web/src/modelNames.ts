// Models as the owner reads them (docs/DESIGN.md → Agents): the provider catalog's display name for the exact model id,
// with the raw id in the tooltip. Pure: no DOM (test/model-names.test.ts).
import type { ModelCatalog, ModelInfo } from './types.ts';

/** The catalog's entry for exactly this id, or undefined (no catalog yet, or the id isn't listed). */
export function modelInfo(catalog: ModelCatalog | undefined, id: string): ModelInfo | undefined {
  return catalog?.models.find(m => m.id === id);
}

/**
 * The model's display name from its provider's catalog, keyed by the exact id. Without one (no catalog yet, the id isn't
 * listed, or its display name is empty) the raw id itself — an explicit fallback; the id is never reworded.
 */
export function modelName(catalog: ModelCatalog | undefined, id: string): string {
  const name = modelInfo(catalog, id)?.displayName;
  return name ? name : id;
}

/** Whether the catalog says this model takes images: true / false as reported, undefined when it doesn't say. */
export function modelTakesImages(catalog: ModelCatalog | undefined, id: string): boolean | undefined {
  return modelInfo(catalog, id)?.imageInput;
}
