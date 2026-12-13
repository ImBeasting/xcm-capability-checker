#!/usr/bin/env node
// Test script for the XCM CI Gate. Runs the gate exactly as CI would
// (INPUT_* env vars) against the repo's own data, plus the scanner.
//
// Usage: node test-gate.mjs [--live]
//   --live  additionally run one live-probe chain (needs network)

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GATE = path.join(HERE, 'xcm-ci-gate.mjs');
const SCANNER = path.join(HERE, 'scanner', 'xcm-audit.js');

let passed = 0;
let failed = 0;

const run = (env, args = []) =>
  spawnSync(process.execPath, [GATE, ...args], {
    cwd: HERE,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 900_000,
  });

const test = (name, fn) => {
  try {
    fn();
    passed += 1;
    console.log(`ok   ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${name}\n     ${e.message.split('\n').join('\n     ')}`);
  }
};

const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

const tmpOut = () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'xcm-gate-test-')), 'outputs');
  fs.writeFileSync(file, '');
  return file;
};

// 1. action.yml structure + YAML validity
test('action.yml parses, declares the required inputs, and maps outputs', () => {
  const text = fs.readFileSync(path.join(HERE, 'action.yml'), 'utf8');
  assert(text.includes("using: 'composite'"), 'not a composite action');
  assert(text.includes('xcm-ci-gate.mjs'), 'does not run xcm-ci-gate.mjs');
  assert(/chains:\n\s+description:[^\n]*\n\s+required: true/.test(text), 'chains input not required');
  assert(text.includes('value: ${{ steps.gate.outputs.verdict }}'), 'verdict output not mapped from the gate step');
  assert(text.includes('value: ${{ steps.gate.outputs.table }}'), 'table output not mapped from the gate step');
  const py = spawnSync('python3', ['-c', 'import sys, yaml; yaml.safe_load(open(sys.argv[1])); print("yaml ok")', path.join(HERE, 'action.yml')], { encoding: 'utf8' });
  if (py.status === 0) assert(py.stdout.includes('yaml ok'), 'yaml.safe_load failed');
  else console.log('     (python3/yaml unavailable, skipped full YAML parse)');
});

// 2. offline pass: full-coverage chains
test('offline pass: Hydration + Acala exit 0', () => {
  const r = run({ INPUT_CHAINS: 'Hydration Acala' });
  assert(r.status === 0, `exit ${r.status}\n${r.stdout}${r.stderr}`);
  assert(r.stdout.includes('| Chain |'), 'no table printed');
  assert(!r.stdout.includes('Gaps:'), 'unexpected gaps');
  assert(r.stdout.includes('gumroad.com/l/xcm-preflight-pack'), 'conversion link missing from output');
});

// 3. offline fail: Peaq lacks DryRunApi/XcmPaymentApi
test('offline fail: Peaq exits 1 and names the runtime API gaps', () => {
  const r = run({ INPUT_CHAINS: 'Peaq' });
  assert(r.status === 1, `expected exit 1, got ${r.status}\n${r.stdout}`);
  assert(r.stdout.includes('FAIL'), 'no FAIL in table');
  assert(/Peaq: DryRunApi live=no registry=no/.test(r.stdout), 'gap list missing DryRunApi detail');
});

// 4. offline fail: Pendulum lacks type-and-then
test('offline fail: Pendulum exits 1 on transfer_assets_using_type_and_then', () => {
  const r = run({ INPUT_CHAINS: 'Pendulum' });
  assert(r.status === 1, `expected exit 1, got ${r.status}\n${r.stdout}`);
  assert(r.stdout.includes('transfer_assets_using_type_and_then = no'), 'gap list missing method detail');
});

// 5. fail-on-gap false: report only
test('fail-on-gap=false reports the gap but exits 0', () => {
  const out = tmpOut();
  const r = run({ INPUT_CHAINS: 'Peaq', INPUT_FAIL_ON_GAP: 'false', GITHUB_OUTPUT: out });
  assert(r.status === 0, `expected exit 0, got ${r.status}\n${r.stdout}`);
  assert(r.stdout.includes('FAIL'), 'table should still show FAIL');
  const written = fs.readFileSync(out, 'utf8');
  assert(written.includes('verdict=fail'), 'GITHUB_OUTPUT missing verdict=fail');
  assert(written.includes('table<<XCM_CI_GATE_EOF'), 'GITHUB_OUTPUT missing table');
});

// 6. unknown chain is an input error
test('unknown chain exits 2 as an input error', () => {
  const r = run({ INPUT_CHAINS: 'NoSuchChain' });
  assert(r.status === 2, `expected exit 2, got ${r.status}\n${r.stdout}`);
  assert(r.stdout.includes('chain not in'), 'missing not-in-matrix gap');
});

// 6b. typo in a real chain name is the same input error
test('chain typo (Hydratoin) exits 2', () => {
  const r = run({ INPUT_CHAINS: 'Hydratoin' });
  assert(r.status === 2, `expected exit 2, got ${r.status}\n${r.stdout}`);
});

// 6c. report-only mode suppresses capability gaps, not input errors
test('fail-on-gap=false still exits 2 on a chain typo', () => {
  const r = run({ INPUT_CHAINS: 'Hydratoin', INPUT_FAIL_ON_GAP: 'false' });
  assert(r.status === 2, `expected exit 2, got ${r.status}\n${r.stdout}`);
  assert(r.stdout.includes('chain not in'), 'missing not-in-matrix detail');
});

// 7. method subset: Pendulum passes on a method it has
test('methods subset: Pendulum + reserve_transfer_assets exits 0', () => {
  const r = run({ INPUT_CHAINS: 'Pendulum', INPUT_METHODS: 'reserve_transfer_assets', INPUT_RUNTIME_APIS: 'none' });
  assert(r.status === 0, `expected exit 0, got ${r.status}\n${r.stdout}`);
});

// 8. case-insensitive chain lookup
test('case-insensitive chain lookup: "hydration" passes', () => {
  const r = run({ INPUT_CHAINS: 'hydration', INPUT_RUNTIME_APIS: '' });
  assert(r.status === 0, `expected exit 0, got ${r.status}\n${r.stdout}`);
  assert(r.stdout.includes('| Hydration |'), 'matrix chain name not used in table');
});

// 9. custom matrix path
test('custom matrix: the 2026-10-29 matrix works too', () => {
  const r = run({ INPUT_CHAINS: 'Hydration', INPUT_MATRIX: path.join(HERE, 'data', 'capability-matrix-2026-10-29.json') });
  assert(r.status === 0, `expected exit 0, got ${r.status}\n${r.stdout}`);
  assert(r.stdout.includes('capability-matrix-2026-10-29.json'), 'header does not name the matrix file');
});

// 9b. runtime-apis validation: unknown token is an input error, not a gap
test('unknown runtime API exits 2', () => {
  const r = run({ INPUT_CHAINS: 'Hydration', INPUT_RUNTIME_APIS: 'XcmPaymentAPI' });
  assert(r.status === 2, `expected exit 2, got ${r.status}\n${r.stdout}${r.stderr}`);
  assert(r.stderr.includes('unknown runtime API'), 'missing input-error message');
});

// 9c. matrix entries with a probe error are setup errors (exit 2), not capability gaps
test('matrix probe-error entry (Penpal) exits 2', () => {
  const r = run({ INPUT_CHAINS: 'Penpal' });
  assert(r.status === 2, `expected exit 2, got ${r.status}\n${r.stdout}`);
  assert(r.stdout.includes('probe error'), 'missing probe-error detail');
});

// 9d. scanner catches same-line empty catches
test('scanner flags `} catch {}` on one line', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xcm-gate-catch-'));
  fs.writeFileSync(path.join(dir, 'one-line.ts'), 'const a = 1;\ntry { a() } catch {}\nconst b = 2; try { b() } catch (e) {}\n');
  const r = spawnSync(process.execPath, [SCANNER, dir], { encoding: 'utf8', timeout: 120_000 });
  assert(r.status === 0, `exit ${r.status}: ${r.stderr}`);
  const hits = (r.stdout.match(/swallowed-error/g) || []).length;
  assert(hits >= 2, `expected 2 same-line swallowed-error findings, got ${hits}\n${r.stdout}`);
});

// 10. step summary written
test('GITHUB_STEP_SUMMARY receives the markdown table', () => {
  const summary = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'xcm-gate-sum-')), 'summary.md');
  const r = run({ INPUT_CHAINS: 'Hydration Peaq', GITHUB_STEP_SUMMARY: summary });
  assert(r.status === 1, 'Peaq should fail the run');
  const written = fs.readFileSync(summary, 'utf8');
  assert(written.includes('| Chain |') && written.includes('| Hydration |') && written.includes('| Peaq |'), 'summary missing table');
});

// 11. scanner selftest
test('scanner --selftest passes', () => {
  const r = spawnSync(process.execPath, [SCANNER, '--selftest'], { encoding: 'utf8', timeout: 120_000 });
  assert(r.status === 0, `exit ${r.status}: ${r.stderr}`);
  assert(r.stdout.includes('selftest ok'), 'missing selftest ok');
});

// 12. scanner runs over this repo
test('scanner runs over the repo without crashing', () => {
  const r = spawnSync(process.execPath, [SCANNER, HERE], { encoding: 'utf8', timeout: 120_000 });
  assert(r.status === 0, `exit ${r.status}: ${r.stderr}`);
  assert(r.stdout.includes('XCM audit triage'), 'missing scanner output');
});

// 13. optional live probe
if (process.argv.includes('--live')) {
  test('live probe: Hydration exits 0', () => {
    const r = run({ INPUT_CHAINS: 'Hydration', INPUT_MODE: 'live', INPUT_RUNTIME_APIS: 'DryRunApi' });
    assert(r.status === 0, `exit ${r.status}\n${r.stdout}\n${r.stderr}`);
    assert(r.stdout.includes('live probe'), 'header does not say live probe');
    assert(r.stdout.includes('| Hydration |'), 'no Hydration row');
  });
  test('live probe: lowercase input is canonicalized against the matrix', () => {
    const r = run({ INPUT_CHAINS: 'hydration', INPUT_MODE: 'live', INPUT_RUNTIME_APIS: 'DryRunApi' });
    assert(r.status === 0, `exit ${r.status}\n${r.stdout}\n${r.stderr}`);
    assert(r.stdout.includes('| Hydration |'), 'canonical chain name missing from table');
  });
  test('live probe: Peaq fails on XcmPaymentApi', () => {
    const r = run({ INPUT_CHAINS: 'Peaq', INPUT_MODE: 'live', INPUT_METHODS: '', INPUT_RUNTIME_APIS: 'XcmPaymentApi' });
    assert(r.status === 1, `expected exit 1, got ${r.status}\n${r.stdout}\n${r.stderr}`);
  });
} else {
  console.log('skip live probe tests (pass --live to run them)');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);