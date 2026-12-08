/** Freshness of a persisted standalone budget sync. Future/invalid timestamps fail closed. */
export function getSyncHealth(
  lastSuccess: Date | null,
  maxAgeMinutes: number,
  now = Date.now()
): 'fresh' | 'stale' | 'never-synced' {
  if (!lastSuccess) return 'never-synced';
  const age = now - lastSuccess.getTime();
  return age >= 0 && age < maxAgeMinutes * 60_000 ? 'fresh' : 'stale';
}
