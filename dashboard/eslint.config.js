import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

const layer = (from, banned, message) => ({
  files: [`src/${from}/**/*.{ts,tsx}`],
  rules: {
    'no-restricted-imports': [
      'error',
      { patterns: banned.map((b) => ({ group: [`@/${b}`, `@/${b}/*`, `**/${b}/*`], message })) },
    ],
  },
});

export default tseslint.config(
  { ignores: ['dist', 'coverage', 'node_modules', '.tmp-*'] },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: { globals: { ...globals.browser } },
    plugins: { 'react-hooks': reactHooks },
    rules: {
      ...reactHooks.configs.recommended.rules,
      '@typescript-eslint/no-explicit-any': 'error',
    },
  },
  { files: ['*.config.{js,ts}', 'scripts/**/*.mjs'], languageOptions: { globals: { ...globals.node } } },
  // Layering: ui -> state -> transport -> simulation -> domain
  layer('domain', ['simulation', 'transport', 'state', 'ui'], 'domain must not depend on other layers'),
  layer('simulation', ['transport', 'state', 'ui'], 'simulation may only import domain'),
  layer('transport', ['state', 'ui'], 'transport may not import state or ui'),
  layer('state', ['simulation', 'ui', 'transport/MockTelemetryAdapter', 'transport/QnxTelemetryAdapter', 'transport/createAdapter'], 'state uses the TelemetryAdapter interface only'),
  layer('ui', ['simulation', 'transport/MockTelemetryAdapter', 'transport/QnxTelemetryAdapter', 'transport/createAdapter'], 'ui must not import simulation or concrete adapters'),
  {
    files: ['src/simulation/**/*.ts'],
    rules: {
      'no-restricted-properties': [
        'error',
        { object: 'Math', property: 'random', message: 'Use the seeded PRNG' },
        { object: 'Date', property: 'now', message: 'Simulation time comes from ticks' },
        { object: 'performance', property: 'now', message: 'Simulation time comes from ticks' },
      ],
      'no-restricted-globals': ['error', 'setTimeout', 'setInterval'],
    },
  },
);
