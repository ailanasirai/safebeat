/**
 * Default recorded runs: the repository's results/ CSV files, the single
 * source of truth (no copies). Vite bundles them as raw text, so they work
 * in the dev server and in the production build. Loaded lazily so a load
 * failure can be shown in the UI.
 */
export interface RecordedSources {
  naive: string;
  safebeat: string;
}

export const RECORDED_FILES = { naive: 'results/safebeat_naive.csv', safebeat: 'results/safebeat_safe.csv' } as const;

export async function loadRecordedSources(): Promise<RecordedSources> {
  const [naive, safebeat] = await Promise.all([
    import('../../../results/safebeat_naive.csv?raw').then((m: { default: string }) => m.default),
    import('../../../results/safebeat_safe.csv?raw').then((m: { default: string }) => m.default),
  ]);
  return { naive, safebeat };
}
