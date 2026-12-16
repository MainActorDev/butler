/** Fill registry model prices from a LiteLLM-format price file the user
 *  downloads (model_prices_and_context_window.json). Butler ships no price
 *  data: the file is large, its keys don't match Butler model ids, and its
 *  repo's licence reports NOASSERTION (checked 2026-12-16). This only reads
 *  the file you point it at and proposes `pricing` for each registry model. */

import type { Pricing } from '../provider/types.ts';
import type { ModelDef, Registry } from '../provider/router.ts';

interface LiteLLMEntry {
  input_cost_per_token?: number;
  output_cost_per_token?: number;
  cache_read_input_token_cost?: number;
  cache_creation_input_token_cost?: number;
}

export interface PriceMatch { modelId: string; model: string; key: string; pricing: Pricing; hadPricing: boolean }
export interface PriceImport { matched: PriceMatch[]; unmatched: Array<{ modelId: string; model: string; tried: string[] }> }

/** USD per token → USD per million tokens, without float dust (3e-6 * 1e6 = 2.9999999999999996) */
const perM = (perToken: number): number => Math.round(perToken * 1e12) / 1e6;
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** the keys tried for one model, in order: exact model, `<provider id>/<model>`, `<provider kind>/<model>` */
export function candidateKeys(m: ModelDef, registry: Registry): string[] {
  const prov = registry.providers.find((p) => p.id === m.provider);
  const keys = [m.model, `${m.provider}/${m.model}`, ...(prov ? [`${prov.kind}/${m.model}`] : [])];
  return [...new Set(keys)];
}

export function importLiteLLMPrices(litellm: Record<string, unknown>, registry: Registry): PriceImport {
  const lower = new Map<string, string>();
  for (const k of Object.keys(litellm)) if (!lower.has(k.toLowerCase())) lower.set(k.toLowerCase(), k);
  const out: PriceImport = { matched: [], unmatched: [] };
  for (const m of registry.models) {
    const tried = candidateKeys(m, registry);
    let hit: { key: string; entry: LiteLLMEntry } | null = null;
    for (const t of tried) {
      const key = Object.hasOwn(litellm, t) ? t : lower.get(t.toLowerCase());
      const entry = key !== undefined ? (litellm[key] as LiteLLMEntry | undefined) : undefined;
      if (key !== undefined && entry && num(entry.input_cost_per_token) && num(entry.output_cost_per_token)) { hit = { key, entry }; break; }
    }
    if (!hit) { out.unmatched.push({ modelId: m.id, model: m.model, tried }); continue; }
    const e = hit.entry;
    const pricing: Pricing = {
      inputPerMTok: perM(e.input_cost_per_token!),
      outputPerMTok: perM(e.output_cost_per_token!),
      ...(num(e.cache_read_input_token_cost) ? { cacheReadPerMTok: perM(e.cache_read_input_token_cost) } : {}),
      ...(num(e.cache_creation_input_token_cost) ? { cacheWritePerMTok: perM(e.cache_creation_input_token_cost) } : {}),
    };
    out.matched.push({ modelId: m.id, model: m.model, key: hit.key, pricing, hadPricing: m.pricing !== undefined });
  }
  return out;
}

/** a new registry with the matched prices applied; models that already have pricing keep it unless `overwrite` */
export function applyPrices(registry: Registry, imp: PriceImport, overwrite = false): Registry {
  const byId = new Map(imp.matched.map((m) => [m.modelId, m.pricing]));
  return {
    ...registry,
    models: registry.models.map((m) => {
      const p = byId.get(m.id);
      if (!p || (m.pricing && !overwrite)) return m;
      return { ...m, pricing: p };
    }),
  };
}
