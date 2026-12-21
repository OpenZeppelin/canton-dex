const getSeenKey = (identity: string) => JSON.stringify(['seen-onboardings', identity]);

/** The IDs of the onboardings that the operator opened in this browser. Failed storage gives none. */
export function listSeenOnboardingIds(identity: string | null): string[] {
  if (!identity) return [];
  try {
    const value: unknown = JSON.parse(localStorage.getItem(getSeenKey(identity)) ?? '[]');
    return Array.isArray(value) ? value.filter((id: unknown): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

/** Records that the operator opened an onboarding. Failed storage keeps the record for this page only. */
export function markOnboardingSeen(identity: string | null, id: string) {
  if (!identity) return;
  const ids = listSeenOnboardingIds(identity);
  if (ids.includes(id)) return;
  try {
    localStorage.setItem(getSeenKey(identity), JSON.stringify([...ids, id]));
  } catch {
    // The record only removes the onboarding from the unseen count.
  }
}
