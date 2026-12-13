#!/usr/bin/env node
'use strict';

// Heuristic triage for Polkadot XCM / ParaSpell integrations.
// It reads files only — never imports or executes scanned code.
// Findings are candidates for manual review, not proof of a bug.

const fs = require('fs');
const path = require('path');
const os = require('os');

const SKIP = new Set(['node_modules', 'dist', 'build', 'coverage', '.git', '.turbo', '.next']);

const RULES = [
  {
    id: 'lifecycle-clone-leak',
    severity: 'H',
    message: 'clone() without a nearby disconnect() — check every path, including throws',
    reference: 'CHECKLIST §6; ParaSpell #2063/#2165 and report B',
    test: (lines, i) => {
      if (!/\.clone\s*\(\s*\)/.test(lines[i])) return null;
      const next = lines.slice(i, i + 20).join('\n');
      if (!/\.init\s*\(/.test(next)) return null;
      const window = lines.slice(i, i + 120).join('\n');
      if (/\.disconnect\s*\(/.test(window)) return null;

      // Ownership transfer: a clone returned to the caller is released by the caller,
      // so the absence of a disconnect here is not a leak.
      let name = null;
      const assigned = lines[i].match(/([A-Za-z_$][\w$]*)\s*=\s*[^=]*\.clone\s*\(\s*\)/);
      if (assigned) {
        name = assigned[1];
      } else {
        // The clone may sit on a continuation line of a multi-line assignment.
        const prev = lines.slice(Math.max(0, i - 2), i).join('\n');
        const m2 = prev.match(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/);
        if (m2) name = m2[1];
      }
      if (name) {
        const tail = lines.slice(i, i + 80);
        const ret = tail.findIndex((l) => /^\s*return\b/.test(l));
        if (ret >= 0) {
          // Ownership transfer means the clone is returned as a value or property.
          // A clone passed as a call argument in a return expression is not transferred.
          const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const prop = new RegExp(`(?:^|[{,\\s])${escaped}\\s*(?:,|:|\\}|;|$)`, 'm');
          if (prop.test(tail.slice(ret, ret + 15).join('\n'))) return null;
        }
      }

      return 'clone()+init() with no disconnect in the next 120 lines';
    }
  },
  {
    id: 'slippage-ignored',
    severity: 'H',
    message: 'getAmountOut has no slippage handling — quote and execution can disagree',
    reference: 'CHECKLIST §3; ParaSpell #2309/#2308',
    test: (lines, i) => {
      if (!/^\s*(?:async\s+)?getAmountOut\s*[<(]/.test(lines[i])) return null;
      if (/abstract\s|;\s*$/.test(lines[i])) return null;
      const body = lines.slice(i, i + 60).join('\n');
      return /slippage/i.test(body) ? null : 'getAmountOut body never mentions slippage';
    }
  },
  {
    id: 'bigint-unsafe',
    severity: 'H',
    message: 'BigInt() on a Number/parseFloat/decimal string can throw or lose precision',
    reference: 'CHECKLIST §1; ParaSpell #2280/#2285',
    test: (lines, i) => {
      const l = lines[i];
      if (/BigInt\s*\(\s*(Number|parseFloat|parseInt)\s*\(/.test(l)) return 'BigInt(Number(...))';
      if (/BigInt\s*\(\s*['"][\d,]*\.\d+['"]\s*\)/.test(l)) return 'BigInt(decimal string)';
      return null;
    }
  },
  {
    id: 'number-on-money',
    severity: 'M',
    message: 'Number()/parseFloat() on an amount-like value — precision loss before arithmetic',
    reference: 'CHECKLIST §1; ParaSpell #2235',
    test: (lines, i) => {
      const l = lines[i];
      // Left boundary so FixedPointNumber( and similar identifiers do not match.
      const m = /(?<![\w$])(Number|parseFloat|parseInt)\s*\(\s*([A-Za-z_$][\w$.]*)/.exec(l);
      if (!m) return null;
      // A Number() guarded by a safe-integer range check is the intended conversion.
      const near = lines.slice(Math.max(0, i - 5), i + 1).join('\n');
      if (m[1] === 'Number' && /(?:MAX|MIN)_SAFE_INTEGER|SAFE_INT|MAX_SAFE|MIN_SAFE/.test(near)) return null;
      return /(amount|balance|fee|value|deposit|transfer)/i.test(m[2])
        ? `${m[1]}(${m[2]})`
        : null;
    }
  },
  {
    id: 'swallowed-error',
    severity: 'M',
    message: 'Empty catch — a failed fee/balance/weight lookup can become a silent zero',
    reference: 'CHECKLIST §2/§8; ParaSpell #2216/#2247',
    test: (lines, i) => {
      const l = lines[i];
      // Same-line empty block: `} catch {}` or `} catch (e) {}`.
      if (/catch\s*(\([^)]*\))?\s*\{\s*\}/.test(l)) return 'empty catch block (same line)';
      if (!/catch\s*(\([^)]*\))?\s*\{\s*$/.test(l)) return null;
      for (let j = i + 1; j < Math.min(i + 4, lines.length); j++) {
        const t = lines[j].trim();
        if (!t) continue;
        return t === '}' ? 'empty catch block' : null;
      }
      return null;
    }
  },
  {
    id: 'find-first-asset',
    severity: 'M',
    message: '.find() on assets/tokens — duplicate matches are silently collapsed',
    reference: 'CHECKLIST §4; ParaSpell #2251/#2236',
    test: (lines, i) => {
      const l = lines[i];
      return /\.find\s*\(/.test(l) && /(asset|token|currency|location|junction)/i.test(l)
        ? 'asset-like .find()'
        : null;
    }
  },
  {
    id: 'json-location-compare',
    severity: 'M',
    message: 'JSON string equality for structured values is key-order and format sensitive',
    reference: 'CHECKLIST §4; compareLocations in ParaSpell',
    test: (lines, i) =>
      /JSON\.stringify\s*\([^)]*\)\s*===/.test(lines[i]) ? 'stringified comparison' : null
  },
  {
    id: 'hydration-fee-guard',
    severity: 'M',
    message: 'Hydration branch without an explicit feeAsset guard — account mapping can override it',
    reference: 'CHECKLIST §2; ParaSpell #2351/#2313 / commit 04b9f075',
    test: (lines, i) => {
      if (!/startsWith\s*\(\s*['"]Hydration['"]\s*\)/.test(lines[i])) return null;
      const near = lines.slice(Math.max(0, i - 2), i + 4).join('\n');
      return /feeAsset/.test(near) ? null : 'Hydration check ignores explicit feeAsset';
    }
  },
  {
    id: 'default-zero-money',
    severity: 'L',
    message: '|| 0 / ?? 0 on money-like values can mask a missing fee or balance',
    reference: 'CHECKLIST §2',
    test: (lines, i) => {
      const l = lines[i];
      return /(\|\||\?\?)\s*0n?\b/.test(l) && /(fee|amount|balance|weight)/i.test(l)
        ? 'default-zero on money'
        : null;
    }
  }
];

function walk(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') && entry.name !== '.') continue;
    if (SKIP.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|js|mjs|cjs)$/.test(entry.name) && !/\.(test|spec)\./.test(entry.name))
      out.push(full);
  }
  return out;
}

function scanFile(file, root) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const findings = [];
  for (let i = 0; i < lines.length; i++) {
    for (const rule of RULES) {
      if (i > 0 && rule.id === 'slippage-ignored' && /getAmountOut/.test(lines[i - 1])) continue;
      const detail = rule.test(lines, i);
      if (detail) {
        findings.push({
          rule: rule.id,
          severity: rule.severity,
          file: path.relative(root, file),
          line: i + 1,
          message: rule.message,
          detail,
          reference: rule.reference
        });
      }
    }
  }
  return findings;
}

function scan(root) {
  const files = walk(root, []);
  const findings = files.flatMap(f => scanFile(f, root));
  const order = { H: 0, M: 1, L: 2 };
  findings.sort(
    (a, b) =>
      order[a.severity] - order[b.severity] || a.file.localeCompare(b.file) || a.line - b.line
  );
  return { files: files.length, findings };
}

function render({ files, findings }, root) {
  const counts = findings.reduce((acc, f) => ((acc[f.severity] = (acc[f.severity] || 0) + 1), acc), {});
  const out = [];
  out.push(`XCM audit triage — ${root}`);
  out.push(`Scanned ${files} files; ${findings.length} candidate(s): ` +
    `H=${counts.H || 0} M=${counts.M || 0} L=${counts.L || 0}`);
  out.push('Candidates for manual review, not proof. Verify each against the call path.');
  out.push('');
  for (const f of findings) {
    out.push(`[${f.severity}] ${f.file}:${f.line}  ${f.rule}`);
    out.push(`      ${f.message} (${f.detail})`);
    out.push(`      ref: ${f.reference}`);
  }
  return out.join('\n');
}

function selftest() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xcm-audit-'));
  fs.writeFileSync(
    path.join(dir, 'bad.ts'),
    [
      'const destApi = api.clone();',
      'await destApi.init(destination);',
      'const a = Number(balance);',
      'const b = BigInt(Number(x));',
      'async getAmountOut(opts) { return 1n; }',
      'try { x() } catch {',
      '}',
      'const z = 1; try { z() } catch {}',
      'const hit = assets.find(a => a.id === id);',
      'if (JSON.stringify(a) === JSON.stringify(b)) {}'
    ].join('\n')
  );
  fs.writeFileSync(
    path.join(dir, 'owned.ts'),
    [
      'const destApi = api.clone();',
      'await destApi.init(destination);',
      'return destApi;'
    ].join('\n')
  );
  const res = scan(dir);
  const ids = new Set(res.findings.map(f => f.rule));
  const expected = [
    'lifecycle-clone-leak',
    'slippage-ignored',
    'bigint-unsafe',
    'number-on-money',
    'swallowed-error',
    'find-first-asset',
    'json-location-compare'
  ];
  const missing = expected.filter(id => !ids.has(id));
  if (missing.length) {
    console.error('selftest FAILED, missing:', missing.join(', '));
    process.exit(1);
  }
  // The ownership-transfer fixture must come back completely clean:
  // `return destApi;` is an ownership transfer, not a leak.
  const owned = res.findings.filter(f => f.file === 'owned.ts');
  if (owned.length) {
    console.error('selftest FAILED, owned.ts should be clean:', owned.map(f => f.rule).join(', '));
    process.exit(1);
  }
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`selftest ok — ${res.findings.length} findings, all ${expected.length} rules fired`);
}

const arg = process.argv[2];
if (arg === '--selftest') {
  selftest();
} else if (!arg) {
  console.error('usage: node xcm-audit.js <path-to-repo> | --selftest');
  process.exit(2);
} else {
  const root = path.resolve(arg);
  if (!fs.existsSync(root)) {
    console.error(`not found: ${root}`);
    process.exit(2);
  }
  console.log(render(scan(root), root));
}
