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

// ---------------------------------------------------------------------------
// Replay scenarios. Each scenario is one recorded pair from results/ (naive, SafeBeat).
// Vite needs literal import paths, so every pair has its own loader. The CSV text is
// bundled as a separate lazy chunk and only fetched when its scenario is selected.
// ---------------------------------------------------------------------------

export type ReplayScenarioId = 'baseline' | 's3' | 's4';

export interface ReplayScenario {
  id: ReplayScenarioId;
  label: string;
  /** One sentence taken from the repository README (scenario setup and the rule that applies). */
  summary: string;
  files: { naive: string; safebeat: string };
  load: () => Promise<RecordedSources>;
}

export const DEFAULT_SCENARIO_ID: ReplayScenarioId = 'baseline';

async function loadS3(): Promise<RecordedSources> {
  const [naive, safebeat] = await Promise.all([
    import('../../../results/s3_naive.csv?raw').then((m: { default: string }) => m.default),
    import('../../../results/s3_safe.csv?raw').then((m: { default: string }) => m.default),
  ]);
  return { naive, safebeat };
}

async function loadS4(): Promise<RecordedSources> {
  const [naive, safebeat] = await Promise.all([
    import('../../../results/s4_naive.csv?raw').then((m: { default: string }) => m.default),
    import('../../../results/s4_safe.csv?raw').then((m: { default: string }) => m.default),
  ]);
  return { naive, safebeat };
}

export const REPLAY_SCENARIOS: readonly ReplayScenario[] = [
  {
    id: 'baseline',
    label: 'Baseline',
    summary: 'The original recorded pair: the naive controller against SafeBeat.',
    files: RECORDED_FILES,
    load: loadRecordedSources,
  },
  {
    id: 's3',
    label: 'S3 · slow AI',
    summary: 'The AI planner waits 200 ms before each proposal. SafeBeat holds the arm still when a proposal is missing or older than 50 ms (verdict 3, V_HOLD_LATE).',
    files: { naive: 'results/s3_naive.csv', safebeat: 'results/s3_safe.csv' },
    load: loadS3,
  },
  {
    id: 's4',
    label: 'S4 · AI killed',
    summary: 'The AI planner is stopped after 1500 ms. SafeBeat holds the arm still when the AI link is lost (verdict 4, V_HOLD_LOST).',
    files: { naive: 'results/s4_naive.csv', safebeat: 'results/s4_safe.csv' },
    load: loadS4,
  },
];

export function findScenario(id: string | undefined): ReplayScenario | undefined {
  return REPLAY_SCENARIOS.find((s) => s.id === id);
}
