import { memo } from 'react';

export interface SparklineProps {
  values: readonly number[];
  min: number;
  max: number;
  color: string;
  width?: number;
  height?: number;
}

/** Minimal SVG trend line (decorative; values are given as text elsewhere). */
export const Sparkline = memo(function Sparkline({ values, min, max, color, width = 160, height = 36 }: SparklineProps) {
  if (values.length < 2) return <svg width="100%" height={height} aria-hidden="true" />;
  const span = max - min || 1;
  const step = width / (values.length - 1);
  const points = values
    .map((v, i) => {
      const y = height - ((Math.min(max, Math.max(min, v)) - min) / span) * (height - 4) - 2;
      return `${(i * step).toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  return (
    <svg viewBox={`0 0 ${width} ${height}`} width="100%" height={height} preserveAspectRatio="none" aria-hidden="true">
      <polyline points={points} fill="none" stroke={color} strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
    </svg>
  );
});
