# Generic agentic pipeline projection

Self-contained synthetic fixture adapted from the workbench, separate from Canvas production definitions. Copy this directory into an isolated Git repository and run the pinned v0.6.0 CLI. A custom extractor turns a JSON pipeline into graph/v0, reusing the built-in graph renderer. The advisory rule requires declared review if implementation is declared. This does not prove runtime review or prevent bypass paths. The drift removes review and two edges and adds one edge.

```sh
node --test tests/*.test.mjs
node render.mjs fixtures/planned.json fixtures/built-drift.json preview.html
```

The static prototype uses no JS, network, WASM or workers. It is not a native renderer or validated PR artifact. The dedicated public CI validates the pinned CLI, rule tests, repeatable extraction, positive/negative SARIF, saved comparison, PNG/HTML and uploads outputs. Native compatibility is pending until the actual run succeeds. No external contribution submitted. See docs/agent-context-benchmark-design.md and docs/adad-native-artifacts-design.md in Canvas.
