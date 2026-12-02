// A de-duplication key for content: the same content always gives the same key, in every window. Not a security
// token. Pure.

const MASK = (1n << 64n) - 1n;
const PRIME = 0x100000001b3n;
/** Two FNV-1a 64-bit passes, each from its own starting value: the standard offset basis, and that basis reversed. */
const SEEDS = [0xcbf29ce484222325n, 0x84222325cbf29ce4n] as const;

function fnv1a64(bytes: Uint8Array, seed: bigint): bigint {
  let hash = seed;
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * PRIME) & MASK;
  }
  return hash;
}

/** 32 hex characters: two FNV-1a 64-bit passes over the UTF-8 bytes of `text`. */
export function contentKey(text: string): string {
  const bytes = new TextEncoder().encode(text);
  return SEEDS.map((seed) => fnv1a64(bytes, seed).toString(16).padStart(16, '0')).join('');
}
