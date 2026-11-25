/**
 * A second opinion on Flagsmith's numbers, computed from our own job log.
 *
 * Flagsmith's engine is Bayesian. Here we check the same comparison with plain
 * frequentist tools, using the customer as the unit (one value per customer,
 * like Flagsmith's Mean metric), because jobs of one customer are not
 * independent of each other:
 *
 * - Welch's interval for the difference in means.
 * - A seeded bootstrap interval that makes no normality assumption.
 * - A sample ratio check: did the 50/50 split really come out near 50/50?
 *
 * If these agree with Flagsmith, the result does not hinge on one stats engine.
 */
import { mulberry32 } from '../lib/random.js';

export interface Interval {
  /** variant mean minus control mean */
  diff: number;
  low: number;
  high: number;
}

export interface WelchResult extends Interval {
  se: number;
  df: number;
  /** Normal approximation of P(variant mean > control mean). */
  probVariantHigher: number;
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const variance = (xs: number[]) => {
  const m = mean(xs);
  return xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1);
};

/**
 * Error function. Taylor series near zero, continued fraction for the tail.
 * Both are exact formulas, accurate to about 1e-12 here; no fitted constants.
 */
export function erf(x: number): number {
  const ax = Math.abs(x);
  if (ax < 3) {
    // erf(x) = 2/sqrt(pi) * sum (-1)^n x^(2n+1) / (n! (2n+1))
    let term = ax;
    let sum = ax;
    for (let n = 1; n < 100 && Math.abs(term) > 1e-17 * Math.abs(sum); n++) {
      term *= (-ax * ax) / n;
      sum += term / (2 * n + 1);
    }
    return Math.sign(x) * ((2 / Math.sqrt(Math.PI)) * sum);
  }
  // erfc(x) = exp(-x^2) / sqrt(pi) / (x + (1/2) / (x + 1 / (x + (3/2) / (x + ...))))
  let cf = ax;
  for (let k = 60; k >= 1; k--) cf = ax + k / 2 / cf;
  return Math.sign(x) * (1 - Math.exp(-ax * ax) / Math.sqrt(Math.PI) / cf);
}

export const normalCdf = (z: number): number => 0.5 * (1 + erf(z / Math.SQRT2));

/** Inverse normal CDF (Acklam's rational approximation, relative error below 1.2e-9). */
export function normalQuantile(p: number): number {
  if (p <= 0 || p >= 1) throw new RangeError('p must be in (0, 1)');
  const a = [
    -39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239,
  ];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [
    -0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968,
    2.938163982698783,
  ];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const lowP = 0.02425;
  if (p < lowP) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (
      (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
      ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1)
    );
  }
  if (p > 1 - lowP) return -normalQuantile(1 - p);
  const q = p - 0.5;
  const r = q * q;
  return (
    ((((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q) /
    (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1)
  );
}

/** Student t quantile via the Cornish-Fisher expansion. Good to 3 decimals for df >= 5. */
export function tQuantile(p: number, df: number): number {
  const z = normalQuantile(p);
  const z3 = z ** 3;
  const z5 = z ** 5;
  const z7 = z ** 7;
  return (
    z +
    (z3 + z) / (4 * df) +
    (5 * z5 + 16 * z3 + 3 * z) / (96 * df ** 2) +
    (3 * z7 + 19 * z5 + 17 * z3 - 15 * z) / (384 * df ** 3)
  );
}

/** Welch's two sample interval for mean(variant) - mean(control). */
export function welch(control: number[], variant: number[], level = 0.95): WelchResult | undefined {
  if (control.length < 2 || variant.length < 2) return undefined;
  const va = variance(control) / control.length;
  const vb = variance(variant) / variant.length;
  const se = Math.sqrt(va + vb);
  const diff = mean(variant) - mean(control);
  if (se === 0)
    return { diff, low: diff, high: diff, se, df: Infinity, probVariantHigher: diff > 0 ? 1 : diff < 0 ? 0 : 0.5 };
  const df = (va + vb) ** 2 / (va ** 2 / (control.length - 1) + vb ** 2 / (variant.length - 1));
  const t = tQuantile(1 - (1 - level) / 2, df);
  return { diff, low: diff - t * se, high: diff + t * se, se, df, probVariantHigher: normalCdf(diff / se) };
}

/** Percentile bootstrap of mean(variant) - mean(control). Seeded, so the page is reproducible. */
export function bootstrap(control: number[], variant: number[], { iterations = 4000, seed = 1, level = 0.95 } = {}) {
  if (!control.length || !variant.length) return undefined;
  const rng = mulberry32(seed);
  const resampleMean = (xs: number[]) => {
    let s = 0;
    for (let i = 0; i < xs.length; i++) s += xs[Math.floor(rng() * xs.length)]!;
    return s / xs.length;
  };
  const diffs = Array.from({ length: iterations }, () => resampleMean(variant) - resampleMean(control)).sort(
    (a, b) => a - b,
  );
  const at = (q: number) => diffs[Math.min(diffs.length - 1, Math.max(0, Math.round(q * (diffs.length - 1))))]!;
  const alpha = (1 - level) / 2;
  return { diff: mean(variant) - mean(control), low: at(alpha), high: at(1 - alpha) } satisfies Interval;
}

export interface SampleRatio {
  control: number;
  variant: number;
  chiSquare: number;
  pValue: number;
  /** p below 0.001 is the usual alarm for a broken split. */
  mismatch: boolean;
}

/** Chi-square test (1 degree of freedom) that the split matches the planned ratio. */
export function sampleRatio(control: number, variant: number, variantShare = 0.5): SampleRatio {
  const n = control + variant;
  const eb = n * variantShare;
  const ea = n - eb;
  const chiSquare = n === 0 ? 0 : (control - ea) ** 2 / ea + (variant - eb) ** 2 / eb;
  // For 1 degree of freedom, P(X > x) = erfc(sqrt(x / 2)).
  const pValue = 1 - erf(Math.sqrt(chiSquare / 2));
  return { control, variant, chiSquare, pValue, mismatch: pValue < 0.001 };
}
