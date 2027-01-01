/** Local confirmation tokens must never enter a model, tool argument, or web history. */
export function containsLinkCode(value: unknown): boolean {
  return typeof value === 'string' && /KS-?L[1-4]-/iu.test(value.normalize('NFKC').replace(/[\s\p{Cf}]/gu, ''));
}
