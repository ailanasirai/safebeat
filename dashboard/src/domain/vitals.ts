import { VITAL_THRESHOLDS } from './constants';

export type VitalStatus = 'normal' | 'warning' | 'critical';

/** Display classification with illustrative, non-clinical thresholds. */
export function classifyHeartRate(bpm: number): VitalStatus {
  const t = VITAL_THRESHOLDS.heartRateBpm;
  if (bpm < t.critLow || bpm > t.critHigh) return 'critical';
  if (bpm < t.warnLow || bpm > t.warnHigh) return 'warning';
  return 'normal';
}

export function classifySpo2(pct: number): VitalStatus {
  const t = VITAL_THRESHOLDS.spo2Pct;
  if (pct < t.critLow) return 'critical';
  if (pct < t.warnLow) return 'warning';
  return 'normal';
}
