/** Sets a map entry as its newest; past `max` one goes: the oldest `spare` one, else the oldest. */
export function putBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number, spare?: (value: V) => boolean): void {
  map.delete(key);
  map.set(key, value);
  if (map.size <= max) return;
  const worthless = spare && [...map].find(([, v]) => spare(v));
  map.delete(worthless ? worthless[0] : map.keys().next().value!);
}
