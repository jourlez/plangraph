// The sprint number a tracker sprint name ends with (`Sprint 3`, `Nugora Sprint 12`, `Team - Sprint 3`); null for a blank name, no trailing number, or a number outside 1..1,000,000.
export function sprintNumber(name: string | null | undefined): number | null {
  const m = /(\d+)$/.exec(String(name ?? '').trim());
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n >= 1 && n <= 1_000_000 ? n : null;
}
