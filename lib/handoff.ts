// lib/handoff.ts: the handoff delay of the strict rule: sprint[consumer] >= sprint[producer] + (owner differs ? handoffDelay : 0).
// config.handoff_delay, a whole number from 0 to 3, default 1 (the rule since 2.0: another owner's producer is in an earlier sprint). 0 lets a
// dependency of another owner sit in the same sprint; the same owner may always share a sprint. Anything else reads as the default.
const DEFAULT_HANDOFF_DELAY = 1;
const MAX_HANDOFF_DELAY = 3;

export function handoffDelay(config: { handoff_delay?: unknown } | undefined | null): number {
  const v = config?.handoff_delay;
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= MAX_HANDOFF_DELAY ? v : DEFAULT_HANDOFF_DELAY;
}

/** Whole sprints a link's consumer must start after its producer: the handoff rule of the two owners, or the link's own `lag` (a soak, a stabilisation period) when that is longer. */
export function linkGap(config: { handoff_delay?: unknown } | undefined | null, lags: ReadonlyMap<string, number> | undefined, consumer: string, producer: string, ownerDiffers: boolean): number {
  return Math.max(lags?.get(`${consumer}\u0000${producer}`) ?? 0, ownerDiffers ? handoffDelay(config) : 0);
}

/** The one-line warning for a `handoff_delay` that is set and not a whole number from 0 to 3 (it reads as the default), else null. `check` prints it. */
export function handoffDelayProblem(config: { handoff_delay?: unknown } | undefined | null): string | null {
  const v = config?.handoff_delay;
  if (v === undefined || handoffDelay(config) === v) return null;
  const shown = (() => { try { return JSON.stringify(v) ?? String(v); } catch { return String(v); } })().replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').slice(0, 40);
  return `handoff_delay ${shown} is not a whole number from 0 to ${MAX_HANDOFF_DELAY}; the default ${DEFAULT_HANDOFF_DELAY} is used`;
}
