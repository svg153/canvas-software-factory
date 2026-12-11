# Signed architecture contract: first runner integration (#416)

Opt-in, one executable issue / one PR per round. It does not replace the ordinary factory, CI, code review, branch protection, or merge policy. This is a topology witness only; attributes, behavior, runtime dependencies and extraction completeness are not proved.

## Operator workflow

Install trusted Projections v0.4.0, and a static built-in projection in the target repository's base revision. Use a trusted runner/controller installation, separate from the target code. Keep the signer and public-key configuration under operator control, outside the agent's writable context. An absolute public key path outside the target checkout is checked, but this alone is not isolation from an agent running as the same OS identity.

Enable before Plan:

```bash
node runner/sf.mjs architecture /path/to/repo enable
export SF_ARCHITECTURE_REQUIRED=1
export SF_ARCHITECTURE_PUBLIC_KEY=/operator-controlled/architecture-public.pem
```

The Plan and Grill work orders request `.software-factory/architecture-r1.target.json` with `projection`, `base` (exact checkout SHA), and `target` (protocolVersion 0, graph/v0, dag/v0 or architecture/v0, presence present, entity IDs/kinds, relationship IDs/kinds/from/to). Only one executable draft issue is supported. Plan/Grill can revise the proposal until the operator seals it.

After Grill completes successfully:

```bash
node runner/sf.mjs architecture /path/to/repo prepare
```

This extracts the actual baseline without --trust using the pinned native CLI, checks exact commit provenance, captures definition/extraction digests, hashes plan.md and issues-draft.json, normalizes target topology, and exclusively writes the signing payload. It does not generate a key or sign anything. Review the payload AND actual plan/draft; verify their SHA-256 values yourself before signing. An independently controlled Ed25519 signer can create the raw detached signature (example for OpenSSL 3, run only in the operator context with a private key already provisioned):

```bash
openssl pkeyutl -sign -inkey /operator-only/private.pem -rawin \
  -in /path/to/repo/.software-factory/architecture-r1.contract.json \
  -out /path/to/repo/.software-factory/architecture-r1.sig
```

Never expose the private key to the agent, its tools, the repository or Actions. An example test key is not human approval. The controller verifies the signature and the current plan/draft hashes before Grill advances and before Issues materializes work. Missing signature, failed Grill, wrong key or changed plan/draft blocks. No automatic re-sign or overwrite. A replacement needs an operator-managed replan; first pilot has no reset UX.

Review runs before emitting the review work order and can be refreshed via `architecture ... review` while in Review. It verifies the signature, plan, exact recorded PR base/head, baseline extraction and definition digest, then uses Projections on the exact head with the base-owned definition, without --trust. It rechecks live PR metadata before reporting match/deviation/incomplete. Custom extractor, absent/empty extraction, unexpected provenance limitations, missing inputs, wrong digest, changed base/head or multiple PRs cannot be reported as a match. The pinned CLI reports three known generic caveats for exact Git-object extraction (local execution not sandboxed, external toolchains not pinned, immutable Git objects without checkout filters). These are explicitly allowed and retained in review evidence, not silently discarded; other caveats fail closed. Review is advisory, never merge authority. The draft can legitimately evolve after issue creation, so the review checks the signed contract and plan, not the later draft.

## Trust boundaries and limitations

- The trusted operator must configure the public key and keep the mandatory opt-in environment and runner beyond the implementer's write access. Same-UID agents can edit local state, environment or runner; no adversarial isolation claim.
- The signature proves possession of the configured signing key, not human identity or quality of the plan. There is no independent human approval in synthetic CI.
- This is not a transaction spanning the file reads and GitHub issue writes; concurrent hostile filesystem changes are outside the pilot's trust model.
- Only a single PR with unchanged base is covered. Multi-PR rounds, base drift/replanning, per-issue contracts, UI and durable approval provenance remain follow-ups.
- Only IDs, kinds and relationship endpoints are compared. No attribute/data, execution semantics, rules or behavioral checks are replaced. v0.4.0 cannot establish complete extraction coverage.
- No credentials, source execution with --trust, downloads in the runtime runner, paid model or automated merge.
- The normal factory stays unchanged when not enabled. The native CI experiment creates temporary Git commits and a test key; PR metadata is injected rather than calling GitHub on a fictional repository.

Related: #416, #423, #414, #417.

## Canvas inspection panel

In the Pipeline tab, select **Inspeccionar contrato**. This read-only action re-reads the current contract and verifies the detached signature, plan/draft hashes and baseline provenance. It displays the current and target topology, expected differences, bounded redacted plan/draft previews and the full contract digest. The view is an explicit snapshot; refresh after edits and verify the original files in the trusted signing context. The panel does not sign, accept keys, execute HTML, or grant merge authority. It is not a replacement for the native interactive renderer. A previous review is shown only when its round and digest match, and its SHA is explicitly historical until revalidated. Browser CI exercises unsigned, externally signed test fixture and changed-plan states against the real service/CLI.
