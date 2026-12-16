import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { BUTLER_VERSION } from '../src/index.ts';

describe('BUTLER_VERSION', () => {
  it('matches package.json (the constant drifted to 0.3.0 while the package shipped 0.8.0)', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    expect(BUTLER_VERSION).toBe(pkg.version);
  });
});
