// @vitest-environment node
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

// Vitest runs from the dashboard root.
const SRC = join(process.cwd(), 'src');

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name: string) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(name) ? [p] : [];
  });
}

function imports(file: string): string[] {
  const src = readFileSync(file, 'utf8');
  return [...src.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1] ?? '');
}

const all = files(SRC).map((f) => ({ file: relative(SRC, f).split(sep).join('/'), imports: imports(f), text: readFileSync(f, 'utf8') }));
const layerOf = (file: string) => file.split('/')[0] ?? '';

const BANNED: Record<string, RegExp[]> = {
  domain: [/@\/(simulation|transport|state|ui)/, /^react/],
  simulation: [/@\/(transport|state|ui)/, /^react/],
  transport: [/@\/(state|ui)/, /^react/],
  state: [/@\/(simulation|ui)/, /@\/transport\/(MockTelemetryAdapter|QnxTelemetryAdapter|createAdapter)/],
  ui: [/@\/simulation/, /@\/transport/],
};

describe('architecture', () => {
  it('found source files', () => {
    expect(all.length).toBeGreaterThan(20);
  });

  it.each(Object.keys(BANNED))('%s respects the layer boundaries', (layer) => {
    const violations = all
      .filter((f) => layerOf(f.file) === layer)
      .flatMap((f) => f.imports.filter((i) => (BANNED[layer] ?? []).some((re) => re.test(i))).map((i) => `${f.file} -> ${i}`));
    expect(violations).toEqual([]);
  });

  it('simulation uses no wall clock, randomness or timers', () => {
    const bad = all
      .filter((f) => layerOf(f.file) === 'simulation')
      .filter((f) => /Math\.random|Date\.now|performance\.now|setTimeout|setInterval/.test(f.text.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')));
    expect(bad.map((f) => f.file)).toEqual([]);
  });

  it('only createAdapter and the mock adapter import the simulation', () => {
    const importers = all.filter((f) => f.imports.some((i) => i.startsWith('@/simulation'))).map((f) => f.file);
    expect(importers.filter((f) => !f.startsWith('simulation/'))).toEqual(['transport/MockTelemetryAdapter.ts']);
  });

  it('no source uses dangerouslySetInnerHTML or network calls', () => {
    const bad = all.filter((f) => /dangerouslySetInnerHTML|\bfetch\(|new WebSocket|XMLHttpRequest/.test(f.text));
    expect(bad.map((f) => f.file)).toEqual([]);
  });

  it('the telemetry contract is marked provisional', () => {
    const contract = all.find((f) => f.file === 'domain/telemetry.ts');
    expect(contract?.text).toMatch(/PROVISIONAL/);
  });
});
