/**
 * Rough token estimator (avoids pulling in tiktoken as a dep).
 * ~4 chars per token for English text / code is a reasonable heuristic.
 */

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function formatTokenSavings(
  original: number,
  compressed: number,
): string {
  const saved = original - compressed;
  const pct = original > 0 ? ((saved / original) * 100).toFixed(1) : "0";
  return `${saved} tokens saved (${pct}% reduction)`;
}
