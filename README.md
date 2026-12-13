# XCM capability checker

Prints the XCM transfer methods and runtime APIs a Substrate chain exposes, and compares the live probe
with the flags the ParaSpell SDK registry uses.

A chain can accept a connection and still have no way to build the transfer you asked for. This prints
the four transfer methods the SDK can call and the two runtime APIs it prefers, so the gap is visible
before an integration is built.

## GitHub Action: XCM CI Gate

`action.yml` wraps the checker as a pre-merge gate: fail the build when a target chain lacks the XCM
method or runtime API the integration needs. Default mode is offline — it reads the dated capability
matrix in `data/` and needs no network and no dependencies.

```yaml
- uses: ImBeasting/xcm-capability-checker@v1.0.3
  with:
    chains: Hydration Peaq        # target chains, space or comma separated
    # methods: reserve_transfer_assets limited_teleport_assets  # default: all four
    # runtime-apis: DryRunApi XcmPaymentApi                     # default: both, "none" to skip
    # mode: offline               # offline (default) or live
    # run-scanner: 'true'         # also run the static scanner over the repo
```

Inputs:

| Input | Default | Meaning |
|---|---|---|
| `chains` | required | Target chains to check, space or comma separated, case-insensitive. |
| `methods` | all four | Transfer methods to check: `transfer_assets_using_type_and_then`, `limited_reserve_transfer_assets`, `reserve_transfer_assets`, `limited_teleport_assets`. |
| `runtime-apis` | `DryRunApi XcmPaymentApi` | Runtime APIs to check; `none` skips them. |
| `mode` | `offline` | `offline` reads the bundled matrix JSON; `live` installs `@paraspell/sdk` and probes the chains. |
| `sdk-version` | `14.4.4` | Live mode only: the exact `@paraspell/sdk` version to install. The default is the version the bundled matrix was probed with. |
| `matrix` | bundled 2026-11-29 matrix | Path to another matrix JSON (offline mode). |
| `repo-path` | `.` | Repo path for the optional scanner step. |
| `run-scanner` | `false` | `true` runs `scanner/xcm-audit.js` over `repo-path` as a second step. |
| `fail-on-gap` | `true` | `false` reports gaps without failing the build. |

Outputs: `verdict` (`pass`/`fail`) and `table` (the markdown pass/fail table). The table is also
written to the job summary. Exit code is 1 when a chain lacks a requested capability, 2 on a
usage or setup error: an unknown input token (including a chain name the matrix does not know),
or a chain that could not be probed.

Example output:

```
| Chain | Pallet | type-and-then | lim-reserve | reserve | lim-teleport | DryRunApi | XcmPaymentApi | Result |
|---|---|---|---|---|---|---|---|---|
| Hydration | PolkadotXcm | yes | yes | yes | yes | yes | yes | PASS |
| Peaq | PolkadotXcm | yes | yes | yes | yes | no (live no, registry no) | no (live no, registry no) | FAIL |

Gaps:
- Peaq: DryRunApi live=no registry=no; XcmPaymentApi live=no registry=no
```

The static scanner (`scanner/xcm-audit.js`) is a second, optional step in the same action. It reads
code patterns, not chain capabilities: clone leaks, slippage, number-on-money, swallowed errors.
Findings are candidates for manual review, not proof.

Running this in production and hit a real gap? The capability check is also part of the paid XCM
preflight pack ($49); a code-level XCM review runs $250-750:
https://tylerwoods5.gumroad.com/l/xcm-preflight-pack

Local usage without CI:

```
node xcm-ci-gate.mjs --chains "Hydration Peaq"          # offline, exit 1 on gaps
node xcm-ci-gate.mjs --chains Hydration --mode live     # live probe via @paraspell/sdk
node test-gate.mjs                                      # run the test suite
```

## Usage

```
npm install @paraspell/sdk
node check-chain-capabilities.mjs Hydration Peaq Heima BifrostPolkadot
```

Example output:

```
Hydration (PolkadotXcm, HDX 12 decimals)
  transfer_assets_using_type_and_then yes
  limited_reserve_transfer_assets    yes
  reserve_transfer_assets            yes
  limited_teleport_assets            yes
  DryRunApi                          live yes  registry yes
  XcmPaymentApi                      live yes  registry yes

Peaq (PolkadotXcm, PEAQ 18 decimals)
  transfer_assets_using_type_and_then yes
  limited_reserve_transfer_assets    yes
  reserve_transfer_assets            yes
  limited_teleport_assets            yes
  DryRunApi                          live no   registry no
  XcmPaymentApi                      live no   registry no
```

## How the probe works

Each check calls the extrinsic or runtime API with no arguments. A method that exists fails argument
validation with `Incompatible runtime entry`; a missing one fails with `Runtime entry ... not found`.
Anything else is retried once and printed as `?` rather than guessed. The live result is printed next to
the SDK registry flag, because the SDK follows the registry.

A provider serving an old block returns old metadata, so a row can show everything missing. Check the
block height in that case; it is a provider problem, not a chain problem.

## Full matrix

`collect-matrix.mjs` probes every chain in the SDK list, with per-probe timeouts and concurrency 3:

```
npm install @paraspell/sdk
node collect-matrix.mjs > raw.jsonl
```

The result on 2026-10-29 is in `data/` as JSON and CSV. 41 of 45 chains expose all four methods and both
runtime APIs. The exceptions are Pendulum (no `transfer_assets_using_type_and_then`) and Heima,
HeimaPaseo, Peaq and Pendulum (no `DryRunApi` or `XcmPaymentApi`).

## Scope

This checks capabilities, not routes. It does not check asset listings, decimals, existential deposits,
the destination's support for an asset, the reserve chain, XCM version negotiation, or whether a specific
transfer can be built. A row of yes is a necessary condition for a route, not a working route.

## Written up

- https://imbeasting.github.io/xcm-audit/writing/check-chain-capabilities.html
- https://imbeasting.github.io/xcm-audit/writing/xcm-capability-matrix.html

## License

MIT. See [LICENSE](LICENSE).
