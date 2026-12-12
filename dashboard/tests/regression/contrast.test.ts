// @vitest-environment node
/** A01 report item: WCAG 2.1 AA text contrast (4.5:1) for the small-text token pairs. */
import { describe, expect, it } from 'vitest';
import config from '../../tailwind.config';

type Colors = { surface: string; panel: string; raised: string; ink: { DEFAULT: string; muted: string; faint: string }; danger: string; dangerSolid: string; ok: string; warn: string; info: string };
const c = (config.theme?.extend?.colors ?? {}) as unknown as Colors;

function luminance(hex: string): number {
  const n = parseInt(hex.replace('#', ''), 16);
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (ch[0] ?? 0) + 0.7152 * (ch[1] ?? 0) + 0.0722 * (ch[2] ?? 0);
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

describe('contrast tokens', () => {
  const backgrounds = { surface: c.surface, panel: c.panel, raised: c.raised };
  it.each(Object.entries(backgrounds))('faint and muted text are >= 4.5:1 on %s', (_n, bg) => {
    expect(contrast(c.ink.faint, bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(c.ink.muted, bg)).toBeGreaterThanOrEqual(4.5);
  });

  it('white text on the SAFE STOP solid step is >= 4.5:1', () => {
    expect(contrast('#ffffff', c.dangerSolid)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(['ok', 'warn', 'info'] as const)('dark text on the %s solid step is >= 4.5:1', (k) => {
    expect(contrast(c.surface, c[k])).toBeGreaterThanOrEqual(4.5);
  });

  it.each(['ok', 'warn', 'info', 'danger'] as const)('%s status text is >= 4.5:1 on panel', (k) => {
    expect(contrast(c[k], c.panel)).toBeGreaterThanOrEqual(4.5);
  });
});
