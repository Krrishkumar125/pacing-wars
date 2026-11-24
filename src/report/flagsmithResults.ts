/** The parts of Flagsmith's experiment results payload the results page uses. */
export interface VariantInference {
  lift: number;
  ci_low: number;
  ci_high: number;
  chance_to_win: number;
}

export interface MetricResult {
  metric_id: number;
  variants: Record<string, { n: number; sum: number; sum_squares: number }>;
  inference: Record<string, VariantInference | null>;
}

export interface FlagsmithResults {
  metrics: MetricResult[];
  srm_p_value: number | null;
}

/** Accepts the raw GET .../results/ response and returns the payload, or undefined if not computed yet. */
export function parseResults(raw: unknown): FlagsmithResults | undefined {
  const payload = (raw as { results?: { payload?: FlagsmithResults } | null })?.results?.payload;
  return payload && Array.isArray(payload.metrics) ? payload : undefined;
}

export const variantMean = (m: MetricResult, variant: string): number | undefined => {
  const v = m.variants[variant];
  return v && v.n > 0 ? v.sum / v.n : undefined;
};
