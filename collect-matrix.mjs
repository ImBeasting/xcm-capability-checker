#!/usr/bin/env node
// Probes every chain in the ParaSpell SDK chain list and writes one JSON object per line.
//
// Usage:
//   npm install @paraspell/sdk
//   node collect-matrix.mjs > raw.jsonl
//
// Concurrency 3, per-probe timeout 10s, per-chain overall timeout 75s. A transient failure is recorded
// as null or an error row; re-run before relying on a missing value.

import { Builder, CHAINS } from '@paraspell/sdk'

const METHODS = ['transfer_assets_using_type_and_then','limited_reserve_transfer_assets','reserve_transfer_assets','limited_teleport_assets']
const APIS = [['DryRunApi','dry_run_call'],['XcmPaymentApi','query_xcm_weight']]
const T = (p, ms, label) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout:' + label)), ms))])
const classify = (e) => { const m = String(e?.message ?? e); if (/not found/i.test(m)) return false; if (/Incompatible runtime entry/i.test(m)) return true; return null }
const probe = async (fn) => { try { await T(Promise.resolve().then(fn), 10000, 'probe'); return true } catch (e) { return classify(e) } }

const one = async (chain) => {
  const api = Builder().from(chain).api
  const out = { chain }
  try {
    await T(api.init(chain), 30000, 'init')
    const blk = await T(api.api.getFinalizedBlock(), 15000, 'block').catch(() => null)
    out.block = blk?.number ?? null
    const pallet = api.hasPallet(chain, 'XcmPallet') ? 'XcmPallet' : 'PolkadotXcm'
    out.pallet = pallet
    out.methods = {}
    for (const m of METHODS) out.methods[m] = api.untypedApi ? await probe(() => api.untypedApi.tx[pallet][m]().getEncodedData()) : await api.hasMethod(pallet, m)
    out.runtime = {}
    for (const [n, m] of APIS) {
      const live = api.untypedApi ? await probe(() => api.untypedApi.apis[n][m]()) : await api.hasRuntimeApi(n)
      const registry = n === 'DryRunApi' ? api.hasDryRunSupport(chain) : api.hasXcmPaymentApiSupport(chain)
      out.runtime[n] = { live, registry }
    }
    const props = await T(api.getSystemProperties(), 10000, 'props').catch(() => null)
    out.native = props ? { symbol: props.tokenSymbol, decimals: props.tokenDecimals } : null
  } catch (e) {
    out.error = String(e?.message ?? e).slice(0, 120)
  } finally {
    try { await T(api.disconnect(true), 5000, 'disconnect') } catch {}
  }
  return out
}

const runOne = (chain) => Promise.race([
  one(chain),
  new Promise((resolve) => setTimeout(() => resolve({ chain, error: 'overall timeout' }), 75000)),
])

const queue = [...CHAINS]
const results = []
const workers = Array.from({ length: 3 }, async () => {
  while (queue.length) {
    const c = queue.shift()
    const r = await runOne(c)
    results.push(r)
    console.error('done', c, results.length)
  }
})
await Promise.all(workers)
results.sort((a, b) => a.chain.localeCompare(b.chain))
for (const r of results) console.log(JSON.stringify(r))
process.exit(0)
