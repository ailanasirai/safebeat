import type { SupervisorState } from '@/domain/telemetry';
import type { VitalStatus } from '@/domain/vitals';

/** Tailwind class sets for supervisor states. Colour is always paired with icon and text. */
export const STATE_CLASSES: Record<SupervisorState, { text: string; border: string; bg: string; solid: string }> = {
  NORMAL: { text: 'text-ok', border: 'border-ok/50', bg: 'bg-ok/10', solid: 'bg-ok text-surface' },
  DEGRADED: { text: 'text-warn', border: 'border-warn/60', bg: 'bg-warn/10', solid: 'bg-warn text-surface' },
  SAFE_STOP: { text: 'text-danger', border: 'border-danger/70', bg: 'bg-danger/10', solid: 'bg-dangerSolid text-white' },
  RECOVER: { text: 'text-info', border: 'border-info/60', bg: 'bg-info/10', solid: 'bg-info text-surface' },
};

export const VITAL_CLASSES: Record<VitalStatus, string> = {
  normal: 'text-ok',
  warning: 'text-warn',
  critical: 'text-danger',
};

/** Chart series colours (hex because Recharts needs raw values). */
export const SERIES = {
  safebeat: '#2dd4bf',
  naive: '#f472b6',
  ai: '#a78bfa',
  reference: '#9aa7b4',
  grid: '#243140',
  axis: '#8794a2',
} as const;
