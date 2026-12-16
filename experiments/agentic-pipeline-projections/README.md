# Generic agentic pipeline projection

Self-contained synthetic fixture adapted from the workbench, separate from Canvas production definitions. Copy this directory into an isolated Git repository and run the pinned v0.6.0 CLI. A custom extractor turns a JSON pipeline into graph/v0, reusing the built-in graph renderer. The advisory rule requires declared review if implementation is declared. This does not prove runtime review or prevent bypass paths. The drift removes review and two edges and adds one edge.

```sh
node --test tests/*.test.mjs
node render.mjs fixtures/planned.json fixtures/built-drift.json preview.html
```

The static prototype uses no JS, network, WASM or workers. It is not a native renderer or validated PR artifact. The dedicated public CI validates the pinned CLI, rule tests, repeatable extraction, positive/negative SARIF, saved comparison, PNG/HTML and uploads outputs. Native extraction, rule verification and export passed in the public CI run below. No external contribution submitted. See docs/agent-context-benchmark-design.md and docs/adad-native-artifacts-design.md in Canvas.

## Verified public evidence (2026-12-16)

- [Native v0.6.0 run](https://github.com/svg153/canvas-software-factory/actions/runs/49684442829): 9 Node tests, 2 rule cases, deterministic scoped extraction, original model pass, drift warning, 4 structural changes (1 added, 3 removed), native PNG/HTML and SARIF.
- [Browser CSP reproduction](https://github.com/svg153/canvas-software-factory/actions/runs/49684900498): the native v0.6.0 HTML renders normally but fails in a sandboxed iframe with a modeled subset of the policy reported in githubnext/projections#1181. Chromium explicitly reports worker-src 'none' blocking worker creation. The static prototype renders and its details element opens. WASM and nested frame constraints are additional code-derived hypotheses, not isolated causal measurements in this test. This is not a test of the actual authenticated GitHub preview.
- [Evidence bundle](https://github.com/svg153/canvas-software-factory/actions/runs/49684900498/artifacts/16946198940): native comparison, static conformance HTML, screenshots and CSP report (30-day retention).

## Conformance prototype: declared paths, not runtime proof

The second negative fixture retains review but adds a direct implement-to-deliver edge. The native existence rule should pass. The independent graph analysis checks reachability with review removed and emits a concrete bypass witness. Unreachable delivery is unknown for path coverage, not vacuous pass. Cycles are traversed with a visited set. The HTML reports these checks separately from the native comparator, so it is an ADAD evidence presentation experiment rather than a replacement Projections viewer. Run `node render.mjs fixtures/planned.json fixtures/built-bypass.json bypass.html`. The updated CI tests the native rule's limitation and the independent path checks; inspect results before making claims.

## Precomputed evidence presentation

Following [the maintainer's confirmation on #1181](https://github.com/githubnext/projections/issues/1181#issuecomment-7755272265), a lightweight precomputed mode may be useful for very large comparisons. The new `precomputed-evidence.mjs` consumes native saved comparison and SARIF, displays native counts and at most 60 rows, shows omissions explicitly and keeps the separate declared-flow check. It includes SHA-256 of input bytes, not a claim of authenticated provenance or independent SARIF binding. It never uses the browser engine, external resources or scripts. The 1,000-row test is a synthetic presentation-bound test, not a performance benchmark. Real comparison sizes, browser time and actual GitHub preview remain to be measured. Native output is retained unchanged.
