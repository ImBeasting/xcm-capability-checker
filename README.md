# XCM capability checker

Prints the XCM transfer methods and runtime APIs a Substrate chain exposes, and compares the live probe
with the flags the ParaSpell SDK registry uses.

A chain can accept a connection and still have no way to build the transfer you asked for. This prints
the four transfer methods the SDK can call and the two runtime APIs it prefers, so the gap is visible
before an integration is built.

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
