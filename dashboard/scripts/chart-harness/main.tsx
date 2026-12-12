/**
 * Dev-only harness (not part of the app bundle). Renders the production
 * LatencyCharts component with synthetic history that forces decimation and
 * contains short gaps, so gap preservation (SB-003) can be checked in a real
 * browser: scripts/chart-gap-check.mjs.
 */
import { createRoot } from 'react-dom/client';
import { INITIAL_TIMING } from '@/domain/constants';
import type { HistorySample } from '@/state/dashboardReducer';
import { LatencyCharts } from '@/ui/panels/LatencyCharts';
import '../../src/index.css';

const N = 600;
function ai(i: number): number | null {
  if (i === 101) return null; // isolated null
  if (i >= 200 && i < 220) return null; // consecutive gap
  if (i === 301) return 210; // one-sample spike
  if (i === 400) return null; // null at a bucket boundary (bucket size 2)
  if (i >= 500 && i < 521 && i % 3 === 0) return null; // mixed valid and null samples
  return 20 + (i % 7);
}
function loop(i: number): number | null {
  if (i === 151) return null;
  if (i === 450) return 60; // narrow over-target spike
  return 10 + ((i % 5) - 2) * 0.1;
}

const history: HistorySample[] = Array.from({ length: N }, (_, i) => ({
  tMs: i * 50,
  safebeatPeriodMs: loop(i),
  naivePeriodMs: 10,
  aiLatencyMs: ai(i),
  heartRateBpm: 72,
  spo2Pct: 98,
}));

function runs(values: (number | null)[]): number {
  let n = 0;
  for (let i = 0; i < values.length; i++) if (values[i] !== null && (i === 0 || values[i - 1] === null)) n++;
  return n;
}

const expected = {
  aiSegments: runs(history.map((h) => h.aiLatencyMs)),
  safebeatSegments: runs(history.map((h) => h.safebeatPeriodMs)),
  aiPeak: 210,
  loopPeak: 60,
};
(window as unknown as { __expected: typeof expected }).__expected = expected;

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <div className="p-4">
      <LatencyCharts history={history} timing={INITIAL_TIMING} mock />
    </div>,
  );
}
