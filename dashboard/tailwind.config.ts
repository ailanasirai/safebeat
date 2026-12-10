import type { Config } from 'tailwindcss';

// Design tokens. Status colours are reserved for supervisor/vital status only.
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        surface: '#0b0f14',
        panel: '#111821',
        raised: '#18212c',
        line: '#243140',
        // faint and muted meet WCAG AA 4.5:1 on surface, panel and raised (tests/regression/contrast.test.ts)
        ink: { DEFAULT: '#e6edf3', muted: '#9aa7b4', faint: '#8794a2' },
        brand: '#2dd4bf',
        ok: '#22c55e',
        warn: '#f59e0b',
        danger: '#ef4444',
        /** Background for white text (SAFE STOP solid step), 5.7:1. */
        dangerSolid: '#c81e1e',
        info: '#60a5fa',
        naive: '#f472b6',
      },
      keyframes: {
        'pulse-slow': { '0%, 100%': { opacity: '1' }, '50%': { opacity: '0.72' } },
      },
      animation: {
        'pulse-slow': 'pulse-slow 1.6s ease-in-out infinite',
      },
      fontFamily: {
        sans: ['"Segoe UI"', 'Inter', 'system-ui', '-apple-system', 'Roboto', 'sans-serif'],
        mono: ['"Cascadia Mono"', 'Consolas', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'monospace'],
      },
    },
  },
  plugins: [],
} satisfies Config;
