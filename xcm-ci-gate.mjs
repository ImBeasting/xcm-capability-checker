#!/usr/bin/env node
// XCM CI Gate — fail a build when a target chain lacks the XCM capability an
// integration needs, before the integration is built.
//
// Modes:
//   offline (default)  read a dated capability matrix JSON (bundled by default)
//   live               probe chains through @paraspell/sdk (installed on demand)
//
// Inputs. In GitHub Actions the action maps its inputs to INPUT_* env vars;
// the same values can be passed as flags for local runs.
//   --chains / INPUT_CHAINS                 required; space or comma separated
//   --methods / INPUT_METHODS               optional; default: the four SDK transfer methods
//   --runtime-apis / INPUT_RUNTIME_APIS     optional; default: DryRunApi XcmPaymentApi
//   --mode / INPUT_MODE                     offline | live
//   --sdk-version / INPUT_SDK_VERSION       live mode only; @paraspell/sdk version to install
//   --matrix / INPUT_MATRIX                 optional matrix JSON path (offline mode)
//   --fail-on-gap / INPUT_FAIL_ON_GAP       true (default) | false
//
// Exit codes: 0 = pass (or gaps reported with --fail-on-gap false),
// 1 = capability gaps with fail-on-gap true, 2 = usage or setup error.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Use the npm that ships with the running node, not whatever npm is first on
// PATH — machines with several node installs can otherwise resolve a broken one.
const NPM_BIN = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MATRIX = path.join(HERE, 'data', 'capability-matrix-2026-11-29.json');

const ALL_METHODS = [
  'transfer_assets_using_type_and_then',
  'limited_reserve_transfer_assets',
  'reserve_transfer_assets',
  'limited_teleport_assets',
];
const SHORT = {
  transfer_assets_using_type_and_then: 'type-and-then',
  limited_reserve_transfer_assets: 'lim-reserve',
  reserve_transfer_assets: 'reserve',
  limited_teleport_assets: 'lim-teleport',
};
const DEFAULT_RUNTIME_APIS = ['DryRunApi', 'XcmPaymentApi'];

// ---------------------------------------------------------------- inputs

const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : null;
};
// Unset and empty env both resolve to null here; the defaults below decide
// what null means per input (an explicit empty runtime-apis still skips them).
const envRaw = (upper) => {
  const v = process.env[`INPUT_${upper}`];
  return v === undefined || v === '' ? null : v;
};

const pick = (flagName, envName) => flag(flagName) ?? envRaw(envName);

const chainsRaw = pick('chains', 'CHAINS');
const mode = (pick('mode', 'MODE') || 'offline').toLowerCase();
const methodsRaw = pick('methods', 'METHODS');
const runtimeRaw = pick('runtime-apis', 'RUNTIME_APIS');
const matrixPath = pick('matrix', 'MATRIX') || DEFAULT_MATRIX;
const failOnGapRaw = pick('fail-on-gap', 'FAIL_ON_GAP');
// Live mode installs this exact SDK version; the default matches the version
// the bundled matrix was probed with, so live and offline agree.
const sdkVersion = pick('sdk-version', 'SDK_VERSION') || '14.4.4';

const splitList = (s) => s.split(/[\s,]+/).filter(Boolean);
const chains = chainsRaw ? splitList(chainsRaw) : [];
const methods = methodsRaw ? splitList(methodsRaw) : ALL_METHODS;
const runtimeTokens = runtimeRaw === null ? DEFAULT_RUNTIME_APIS : splitList(runtimeRaw);
const runtimeApis = runtimeTokens.length === 0 || runtimeTokens[0].toLowerCase() === 'none' ? [] : runtimeTokens;
const failOnGap = failOnGapRaw === null ? true : !['false', '0', 'no'].includes(failOnGapRaw.toLowerCase());

if (chains.length === 0) {
  console.error('usage: node xcm-ci-gate.mjs --chains "<chain> [chain ...]" [--mode offline|live] [--methods "..."] [--runtime-apis "..."] [--matrix path] [--fail-on-gap true|false]');
  process.exit(2);
}
if (!['offline', 'live'].includes(mode)) {
  console.error(`unknown mode: ${mode} (expected offline or live)`);
  process.exit(2);
}
const unknownMethods = methods.filter((m) => !ALL_METHODS.includes(m));
if (unknownMethods.length) {
  console.error(`unknown transfer method(s): ${unknownMethods.join(', ')}; known: ${ALL_METHODS.join(', ')}`);
  process.exit(2);
}
const KNOWN_RUNTIME_APIS = ['DryRunApi', 'XcmPaymentApi'];
const unknownApis = runtimeApis.filter((a) => !KNOWN_RUNTIME_APIS.includes(a));
if (unknownApis.length) {
  console.error(`unknown runtime API(s): ${unknownApis.join(', ')}; known: ${KNOWN_RUNTIME_APIS.join(', ')}`);
  process.exit(2);
}

// ---------------------------------------------------------------- offline

const loadMatrix = () => {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(matrixPath, 'utf8'));
  } catch (e) {
    console.error(`cannot read matrix ${matrixPath}: ${e.message}`);
    process.exit(2);
  }
  if (!Array.isArray(raw)) {
    console.error(`matrix ${matrixPath} is not a JSON array`);
    process.exit(2);
  }
  const byName = new Map();
  for (const entry of raw) {
    if (entry && typeof entry.chain === 'string') byName.set(entry.chain.toLowerCase(), entry);
  }
  return { raw, byName };
};

// Lenient matrix load used only to canonicalize chain names for live mode.
// The SDK resolves chain names case-sensitively; the matrix carries the
// registered spellings. Unreadable matrix or unknown names fall through.
const loadNames = () => {
  try {
    const raw = JSON.parse(fs.readFileSync(matrixPath, 'utf8'));
    if (!Array.isArray(raw)) return new Map();
    const byName = new Map();
    for (const entry of raw) {
      if (entry && typeof entry.chain === 'string') byName.set(entry.chain.toLowerCase(), entry);
    }
    return byName;
  } catch {
    return new Map();
  }
};

const canonicalChains = (input) => {
  if (mode !== 'live') return input;
  const names = loadNames();
  return input.map((c) => names.get(c.toLowerCase())?.chain ?? c);
};

// ---------------------------------------------------------------- live

const PROBE_SCRIPT = `
import { Builder } from '@paraspell/sdk'

const METHODS = ${JSON.stringify(ALL_METHODS)}
const RUNTIME_APIS = [['DryRunApi', 'dry_run_call'], ['XcmPaymentApi', 'query_xcm_weight']]

const classify = (error) => {
  const msg = error instanceof Error ? error.message : String(error)
  if (/not found/i.test(msg)) return false
  if (/Incompatible runtime entry/i.test(msg)) return true
  return null
}

// Per-call timeout: a stalled RPC fails this probe as unknown (?) instead of
// hanging the whole run until the outer spawnSync kill. Applies to every
// network call below: init, system properties, header, and each probe.
const CALL_TIMEOUT_MS = 60000
const withTimeout = (p, ms = CALL_TIMEOUT_MS) => Promise.race([
  p,
  new Promise((_, reject) => setTimeout(() => reject(new Error('probe timeout')), ms)),
])

const probe = async (fn) => {
  try {
    await withTimeout(fn())
    return true
  } catch (e) {
    const first = classify(e)
    if (first !== null) return first
    await new Promise((r) => setTimeout(r, 1500))
    try {
      await withTimeout(fn())
      return true
    } catch (e2) {
      return classify(e2)
    }
  }
}

const chains = JSON.parse(process.env.GATE_CHAINS)
const out = {}
for (const chain of chains) {
  const api = Builder().from(chain).api
  try {
    // Metadata fetch can be slow on cold chains; give init double the call timeout.
    await withTimeout(api.init(chain), 120000)
    const pallet = api.hasPallet(chain, 'XcmPallet') ? 'XcmPallet' : 'PolkadotXcm'
    // System properties are cosmetic in the gate; a failure or stall here must
    // not sink the whole chain row.
    let props = null
    try {
      props = await withTimeout(api.getSystemProperties())
    } catch {}
    let block = null
    try {
      const header = await withTimeout(api.rpc.chain.getHeader())
      block = header.number.toNumber()
    } catch {}
    const entry = {
      chain,
      pallet,
      block,
      native: { symbol: props?.tokenSymbol ?? null, decimals: props?.tokenDecimals ?? null },
      methods: {},
      runtime: {},
    }
    for (const method of METHODS) {
      entry.methods[method] = api.untypedApi
        ? await probe(() => api.untypedApi.tx[pallet][method]().getEncodedData())
        : await api.hasMethod(pallet, method)
    }
    for (const [name, method] of RUNTIME_APIS) {
      entry.runtime[name] = {
        live: api.untypedApi
          ? await probe(() => api.untypedApi.apis[name][method]())
          : await api.hasRuntimeApi(name),
        registry: name === 'DryRunApi' ? api.hasDryRunSupport(chain) : api.hasXcmPaymentApiSupport(chain),
      }
    }
    out[chain] = entry
  } catch (e) {
    out[chain] = { error: e instanceof Error ? e.message : String(e) }
  } finally {
    try { await api.disconnect(true) } catch {}
  }
}
console.log(JSON.stringify(out))
process.exit(0)
`;

const runLive = (probeChains) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xcm-ci-gate-'));
  fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'xcm-ci-gate-live', private: true, type: 'module' }));
  fs.writeFileSync(path.join(tmp, 'probe.mjs'), PROBE_SCRIPT);
  console.error(`[xcm-ci-gate] installing @paraspell/sdk@${sdkVersion} in ${tmp} ...`);
  // Prefer the npm-cli.js shipped with the running node; the npm on PATH can
  // belong to a different (even broken) node install. Prepend the running
  // node's bin dir to PATH so package lifecycle scripts (`sh -c node ...`)
  // resolve the same node.
  const npmCli = path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const installArgs = ['install', '--no-fund', '--no-audit', '--loglevel=error', `@paraspell/sdk@${sdkVersion}`];
  const childEnv = { ...process.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ''}` };
  const install = fs.existsSync(npmCli)
    ? spawnSync(process.execPath, [npmCli, ...installArgs], { cwd: tmp, encoding: 'utf8', timeout: 300_000, env: childEnv })
    : spawnSync(NPM_BIN, installArgs, { cwd: tmp, encoding: 'utf8', timeout: 300_000, env: childEnv });
  if (install.status !== 0) {
    console.error(`[xcm-ci-gate] npm install failed:\n${install.stderr || install.stdout}`);
    process.exit(2);
  }
  console.error(`[xcm-ci-gate] probing ${probeChains.length} chain(s) ...`);
  // Budget: install buffer + per-chain worst case (6 probes x (60s call + 1.5s retry)), capped.
  const spawnTimeout = Math.min(3_600_000, (180 + probeChains.length * 800) * 1000);
  const run = spawnSync(process.execPath, ['probe.mjs'], {
    cwd: tmp,
    encoding: 'utf8',
    timeout: spawnTimeout,
    env: { ...process.env, GATE_CHAINS: JSON.stringify(probeChains) },
  });
  if (run.status !== 0) {
    console.error(`[xcm-ci-gate] probe failed:\n${run.stderr || run.stdout}`);
    process.exit(2);
  }
  const jsonLine = run.stdout.trim().split('\n').filter((l) => l.startsWith('{')).pop();
  if (!jsonLine) {
    console.error(`[xcm-ci-gate] probe produced no JSON:\n${run.stdout}`);
    process.exit(2);
  }
  const byName = new Map();
  for (const [name, entry] of Object.entries(JSON.parse(jsonLine))) byName.set(name.toLowerCase(), entry);
  return { raw: Object.values(JSON.parse(jsonLine)), byName };
};

// ---------------------------------------------------------------- checks

const fmt = (v) => (v === true ? 'yes' : v === false ? 'no' : '?');

const checkChain = (chain) => {
  const key = chain.toLowerCase();
  const entry = (mode === 'live' ? live.byName : offline.byName).get(key);
  if (!entry) {
    // A chain name the data source does not know is an input error (typo or
    // unsupported chain), not a capability verdict: exit 2, not 1.
    return {
      chain,
      found: false,
      error: true,
      verdict: 'FAIL',
      gaps: [`chain not in ${mode === 'live' ? 'live probe results' : path.basename(matrixPath)}`],
      cells: {},
    };
  }
  if (entry.error) {
    return {
      chain: entry.chain || chain,
      pallet: null,
      found: true,
      error: true,
      verdict: 'FAIL',
      gaps: [`probe error: ${entry.error}`],
      cells: {},
    };
  }
  const cells = {};
  const gaps = [];
  for (const m of methods) {
    const v = entry.methods?.[m];
    cells[m] = v === true ? 'yes' : v === false ? 'no' : '?';
    if (v !== true) gaps.push(`${m} = ${cells[m]}`);
  }
  for (const name of runtimeApis) {
    const r = entry.runtime?.[name];
    const live = r?.live ?? null;
    const registry = r?.registry ?? null;
    cells[name] = live === true && registry === true ? 'yes' : live === false || registry === false ? `no (live ${fmt(live)}, registry ${fmt(registry)})` : '?';
    if (!(live === true && registry === true)) gaps.push(`${name} live=${fmt(live)} registry=${fmt(registry)}`);
  }
  return {
    chain: entry.chain || chain,
    pallet: entry.pallet ?? null,
    found: true,
    verdict: gaps.length ? 'FAIL' : 'PASS',
    gaps,
    cells,
  };
};

// ---------------------------------------------------------------- render

const render = (results) => {
  const lines = [];
  const header =
    mode === 'live'
      ? `XCM CI Gate — live probe via @paraspell/sdk, ${new Date().toISOString().slice(0, 10)}`
      : `XCM CI Gate — offline, matrix ${path.basename(matrixPath)} (${offline.raw.length} entries)`;
  lines.push(header);
  lines.push('');
  const cols = ['Chain', 'Pallet', ...methods.map((m) => SHORT[m] || m), ...runtimeApis];
  lines.push(`| ${cols.join(' | ')} | Result |`);
  lines.push(`|${cols.map(() => '---').join('|')}|---|`);
  for (const r of results) {
    const cells = [r.chain, r.pallet ?? '—'];
    for (const m of methods) cells.push(r.found && !r.cells[m] ? '—' : r.cells[m] ?? '—');
    for (const name of runtimeApis) cells.push(r.found && !r.cells[name] ? '—' : r.cells[name] ?? '—');
    cells.push(r.verdict);
    lines.push(`| ${cells.join(' | ')} |`);
  }
  lines.push('');
  const failing = results.filter((r) => r.verdict === 'FAIL');
  if (failing.length) {
    lines.push('Gaps:');
    for (const r of failing) lines.push(`- ${r.chain}: ${r.gaps.join('; ')}`);
  } else {
    lines.push('No gaps: every requested chain exposes every requested capability.');
  }
  lines.push('');
  lines.push('A yes is a necessary condition for a route, not a working route. Capabilities only; no asset listings, decimals, or ED checks.');
  lines.push('Hit a real gap? The capability check is also part of the paid XCM preflight pack ($49); a code-level XCM review runs $250-750: https://tylerwoods5.gumroad.com/l/xcm-preflight-pack');
  return lines.join('\n');
};

// ---------------------------------------------------------------- main

let offline = null;
let live = null;
if (mode === 'live') live = runLive(canonicalChains(chains));
else offline = loadMatrix();

const results = chains.map(checkChain);
const report = render(results);
const verdict = results.every((r) => r.verdict === 'PASS') ? 'pass' : 'fail';
// A chain that could not be probed is a setup error, not a capability verdict.
const hadProbeError = results.some((r) => r.error);

console.log(report);

if (process.env.GITHUB_STEP_SUMMARY) {
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, report + '\n');
}
if (process.env.GITHUB_OUTPUT) {
  fs.appendFileSync(
    process.env.GITHUB_OUTPUT,
    `verdict=${verdict}\ntable<<XCM_CI_GATE_EOF\n${report}\nXCM_CI_GATE_EOF\n`
  );
}

// Setup/input errors (unknown chain, unprobeable chain, matrix error row)
// exit 2 unconditionally: fail-on-gap=false suppresses capability gaps
// (exit 1) only, never input or probe errors.
if (hadProbeError) process.exit(2);
if (verdict === 'fail' && failOnGap) process.exit(1);
process.exit(0);