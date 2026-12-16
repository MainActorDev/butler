#!/usr/bin/env node
/** butler-prices — fill `pricing` on registry models from a LiteLLM-format
 *  price file you downloaded yourself. Dry run by default (prints matches);
 *  `--write` saves the registry; `--overwrite` also replaces prices a model
 *  already has.
 *
 *    npx tsx bin/butler-prices.ts --from model_prices_and_context_window.json --registry models.json [--write] [--overwrite]
 *
 *  Butler ships no price data (see src/telemetry/prices-import.ts). */
import { readFileSync, writeFileSync } from 'node:fs';
import { parseRegistry } from '../src/provider/router.ts';
import { applyPrices, importLiteLLMPrices } from '../src/telemetry/prices-import.ts';

const args = process.argv.slice(2);
const flag = (n: string): boolean => args.includes(n);
const value = (n: string): string | undefined => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const from = value('--from');
const registryPath = value('--registry');
if (!from || !registryPath) {
  console.error('usage: butler-prices --from <litellm prices json> --registry <models json> [--write] [--overwrite]');
  process.exit(2);
}

const registry = parseRegistry(readFileSync(registryPath, 'utf8'));
const litellm = JSON.parse(readFileSync(from, 'utf8')) as Record<string, unknown>;
const imp = importLiteLLMPrices(litellm, registry);
const overwrite = flag('--overwrite');

for (const m of imp.matched) {
  const p = m.pricing;
  const note = m.hadPricing && !overwrite ? '  (has pricing — kept; --overwrite to replace)' : '';
  console.log(`match  ${m.modelId.padEnd(20)} ← ${m.key}  in ${p.inputPerMTok} / out ${p.outputPerMTok}${p.cacheReadPerMTok !== undefined ? ` / cache-read ${p.cacheReadPerMTok}` : ''}${p.cacheWritePerMTok !== undefined ? ` / cache-write ${p.cacheWritePerMTok}` : ''} USD per M tokens${note}`);
}
for (const u of imp.unmatched) console.log(`none   ${u.modelId.padEnd(20)}   tried: ${u.tried.join(', ')}`);
console.log(`${imp.matched.length} matched, ${imp.unmatched.length} without a price`);

if (flag('--write')) {
  writeFileSync(registryPath, `${JSON.stringify(applyPrices(registry, imp, overwrite), null, 2)}\n`);
  console.log(`wrote ${registryPath}`);
} else {
  console.log('dry run — add --write to save');
}
