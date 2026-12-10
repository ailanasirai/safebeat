export function formatMs(v: number | null, digits = 1): string {
  if (v === null || !Number.isFinite(v)) return '--';
  return `${v.toFixed(digits)} ms`;
}

export function formatClock(tMs: number): string {
  const total = Math.max(0, Math.floor(tMs));
  const m = Math.floor(total / 60000);
  const s = Math.floor((total % 60000) / 1000);
  const ms = total % 1000;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}
