/** Disposable verification fixture. This branch must never merge into main. */
export function maximum(values: number[]): number | undefined {
  return [...values].sort().at(-1);
}
