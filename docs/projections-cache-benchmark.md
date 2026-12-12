# Projections: shared extraction cache vs native MCP benchmark (#418)

Status: **benchmark harness landed, static baseline first.** No new cache is trusted in the
pipeline until the built-in native cache and CI artifact provenance pass the checks below.
Advisory only: never a merge authority, never a mandatory status check.

## What was built

- `runner/lib/projection-cache.mjs` — pure shared extraction cache (no network, no CLI, no trust):
  - **Key**: SHA-256 over the exact repo, base/head SHAs (40-hex, validated), projection ID,
    definition/extractor digest (64-hex), pinned CLI version and relevant config. Any change in
    those inputs yields a different key, so entries are never reused across environments that are
    not provably equivalent.
  - **Pure data only**: secret-like payloads (`ghp_`, `github_pat_`, `sk-`, `AKIA…`, private key
    blocks, `access_token`/`api_key`/`password` assignments, `Bearer …`) are rejected on both read
    and write; validation fails closed.
  - **Bounded**: 256 KB per entry, 200 entries per directory, explicit TTL (default 24 h),
    `pruneCache` drops stale/invalid/unsafe entries and evicts oldest-first beyond the cap.
  - **Atomic writes**: temp file + rename; readers never observe a partial entry and rejected
    writes never touch the directory.
  - `probeNativeCache` — read-only provenance probe for the built-in native cache directory:
    reports `available` and `provenance` (`described` only when every observed entry is parseable,
    key-bound and timestamped). Missing or under-described caches report **unknown**, never a
    fabricated result.
- `tools/projections-cache-compare.mjs` — comparison harness on the same task:
  - Path A `shared-cache`: key-bound lookup → hit serves the cached normalized summary; miss
    extracts fresh and atomically caches **only conclusive** results (`findings` /
    `no-structural-change`). Stale, invalid, unsafe and incomplete results are measured, never
    stored. When the definition digest is not observable the cache path reports unavailability
    instead of inventing a key.
  - Path B `native-mcp`: always a fresh extraction through the pinned Projections CLI
    (reference measurement, no cache involvement).
  - **Read-only tool allowlist**: only `projections`, `gh-projections` and `git` may be invoked;
    `gh` is restricted to GET API reads; `--trust`, installs and downloads are forbidden. Any
    violation fails closed. No trust escalation.
  - **Metrics**: wall time per path, cache hit / stale / failure rates, context bytes of the
    normalized summaries, and provider-reported input/output tokens and cost **only when the
    fixture explicitly provides them** — missing telemetry is reported as `null`/`unknown`,
    never as zero.
  - Bounded artifact (`projections-cache-compare/v1`, ≤1 MB), exit 3 whenever either path is
    incomplete: unknown is never clear.
- The harness performs **no LLM/provider calls at all**: there are no paid runs. Live mode uses
  the already-installed pinned Projections 0.4.0 CLI only; `--stub` runs fully offline against a
  fixture for deterministic CI coverage (`runner/test/issue-418.test.mjs`).

## Static baseline (stub mode, deterministic)

| Measurement | Result |
| --- | --- |
| First run (miss → fresh extraction → atomic cache write) | conclusive, `cachedWrites: 1` |
| Second run, same key (hit) | conclusive, `cacheHit: true`, `cachedWrites: 0` |
| Stale entry (past TTL) | re-extracted, counted `staleHits: 1`, never served as current |
| Incomplete evidence (provider absent) | exit 3 on both paths, cache directory stays empty |
| Raw extraction payloads in artifact | never embedded (only normalized bounded summaries) |

Live numbers against a real PR follow the same methodology recorded in
`docs/projections-go-no-go.md` (#364): baseline metadata read ~0.4 s, full dry run ~10.6 s with
the pinned CLI installed. The cache path removes the extraction cost only on a provably equivalent
key hit; it never removes the SHA revalidation.

## Constraints honored (#418)

- Built-in native cache and CI artifact provenance are probed **before** any new cache is trusted.
- Exact repo SHA + definition/extractor digest + CLI version + relevant config in the key; only
  pure data cacheable across equivalent environments; no secrets; bounded size/TTL/atomic writes.
- Precomputed JSON vs projections MCP compared on the same tasks; read-only tool allowlist;
  no trust escalation.
- Wall time, cache hit, context bytes, provider-reported tokens/cost when available, and
  failure/stale rates measured; missing telemetry is unknown, not zero.
- No paid runs until budget agreed; static baseline first. The harness itself never calls a
  provider.

## Future extensions (not implemented here)

- Wiring the cache into the review phase behind the existing `SF_PROJECTIONS_ENABLED` opt-in gate,
  with the native-cache provenance probe as a precondition (#364 gate semantics unchanged).
- Benchmark corpus integration (#419) to compare precomputed JSON vs MCP across Copilot/Codex/
  Claude/OpenCode runners where available; runner-specific token/cost capture stays provider-dependent
  and remains `unknown` until a provider reports it.
- Multi-task batch mode with aggregated stale/failure rates over the corpus.