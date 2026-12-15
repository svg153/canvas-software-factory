# Signed architecture contract: first runner integration (#416)

Opt-in, one executable issue / one PR per round. It does not replace the ordinary factory, CI, code review, branch protection, or merge policy. This is a topology witness only; attributes, behavior, runtime dependencies and extraction completeness are not proved.

## Operator workflow

Install trusted Projections v0.4.0, and a static built-in projection in the target repository's base revision. A target repository may define no projections of its own; the built-in extractor defaults still apply. Plan and Grill work orders therefore ship a discovery path: `projections list --revision <base> --json` (the CLI does not accept `<base>` as a positional argument), `projections extractor list` (built-in extractors of the pinned CLI) and `projections show <base> -p <id> --definition-revision <base> --json --no-cache` to verify the chosen projection ID before modeling the target extraction. The pinned CLI is the `projections` binary invoked directly: agents confirm it with `projections --version` (expected `projections 0.4.0`) and resolve it from `PATH` when missing. It must never be invoked as a subcommand of another CLI — `projections` is not a subcommand of any harness binary, and such an invocation fails with `unknown command`. Use a trusted runner/controller installation, separate from the target code. Keep the signer and public-key configuration under operator control, outside the agent's writable context. An absolute public key path outside the target checkout is checked, but this alone is not isolation from an agent running as the same OS identity.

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

### Platform-identity approval (ADR 0008, option B)

Teams operating on GitHub already have authenticated platform identities, so a dedicated keypair per approver adds cost without adding trust when the approver is the repository owner anyway. The runner therefore also accepts a platform-identity approval record instead of a detached signature:

```bash
export SF_ARCHITECTURE_REQUIRED=1
export SF_APPROVAL_ALLOWED_LOGINS=owner-login   # comma-separated, case-insensitive, fail-closed
sf.mjs architecture approve /path/to/repo
```

This runs only after Grill is done and the contract is sealed. It verifies the current plan/draft hashes, resolves the authenticated identity via `gh api user`, requires that login to be in `SF_APPROVAL_ALLOWED_LOGINS` (no allowlist means no approval), and exclusively writes `architecture-rN.approval.json` (0600) binding `{repo, round, contractDigest, approver {login, id}, approvedAt}` to the exact contract bytes. Every read that consumes approval re-verifies the record against the current contract digest and re-checks the live `gh api user` identity against the allowlist; a removed or changed approver invalidates the approval. The Ed25519 signature path is unchanged and takes precedence when both are present. The approval record proves an authenticated platform login approved the exact digest; it is not a claim of offline human review quality. See [ADR 0008](adr/0008-contract-approval-identity.md).

Review runs before emitting the review work order and can be refreshed via `architecture ... review` while in Review. It verifies the signature, plan, exact recorded PR base/head, baseline extraction and definition digest, then uses Projections on the exact head with the base-owned definition, without --trust. It rechecks live PR metadata before reporting match/deviation/incomplete. Custom extractor, absent/empty extraction, unexpected provenance limitations, missing inputs, wrong digest, changed base/head or multiple PRs cannot be reported as a match. The pinned CLI reports three known generic caveats for exact Git-object extraction (local execution not sandboxed, external toolchains not pinned, immutable Git objects without checkout filters). These are explicitly allowed and retained in review evidence, not silently discarded; other caveats fail closed. Review is advisory, never merge authority. The draft can legitimately evolve after issue creation, so the review checks the signed contract and plan, not the later draft.

## Trust boundaries and limitations

- The trusted operator must configure the public key and keep the mandatory opt-in environment and runner beyond the implementer's write access. Same-UID agents can edit local state, environment or runner; no adversarial isolation claim.
- The signature proves possession of the configured signing key, not human identity or quality of the plan. There is no independent human approval in synthetic CI. The platform-identity alternative proves an allowlisted authenticated `gh` login approved the exact contract digest; its trust rests on the platform account and its credentials, not on a dedicated keypair.
- This is not a transaction spanning the file reads and GitHub issue writes; concurrent hostile filesystem changes are outside the pilot's trust model.
- Only a single PR with unchanged base is covered. Multi-PR rounds, base drift/replanning, per-issue contracts, UI and durable approval provenance remain follow-ups.
- Only IDs, kinds and relationship endpoints are compared. No attribute/data, execution semantics, rules or behavioral checks are replaced. v0.4.0 cannot establish complete extraction coverage.
- No credentials, source execution with --trust, downloads in the runtime runner, paid model or automated merge.
- The normal factory stays unchanged when not enabled. The native CI experiment creates temporary Git commits and a test key; PR metadata is injected rather than calling GitHub on a fictional repository.

Related: #416, #423, #414, #417.

## Canvas inspection panel

In the Pipeline tab, select **Inspeccionar contrato**. This read-only action re-reads the current contract and verifies the detached signature, plan/draft hashes and baseline provenance. It displays the current and target topology, expected differences, bounded redacted plan/draft previews and the full contract digest. The view is an explicit snapshot; refresh after edits and verify the original files in the trusted signing context. The panel does not sign, accept keys, execute HTML, or grant merge authority. It is not a replacement for the native interactive renderer. A previous review is shown only when its round and digest match, and its SHA is explicitly historical until revalidated. Browser CI exercises unsigned, externally signed test fixture and changed-plan states against the real service/CLI.

## Technical audit and reproducible evidence (2026-12-12)

The controller consumes the exact signed draft snapshot when materializing issues, rather than reopening the mutable draft after verification. Contract/plan and PR identity are rechecked after extraction. Local reads are bounded and reject symlinked state-directory/file inputs; file identity is checked at open. These controls do not establish an adversarial filesystem sandbox or transaction spanning GitHub writes. The operator must keep the controller, public-key configuration and signer outside the implementer's write access. Redacted previews are best-effort, not a complete DLP mechanism.

The [durable evidence archive](https://github.com/svg153/canvas-software-factory/tree/6c14f88542791f6affe00061d15acc4a2b48ac04) contains 19 original files from #423 and #425, a SHA-256 manifest, source commit/run IDs, PNGs, JSON and SARIF. The screenshots are from the earlier exact head bedd2763f6fdd089c16ee23a2f001f79bd9d0edb, not the current head; the [newer native/browser run](https://github.com/svg153/canvas-software-factory/actions/runs/48903070089) on 930aee39a34787b8c68bb4ac0b15667b313def9d passed 10 tests, with 0 expected-topology deviations and 2 detected removals in the negative fixture. No independent human signature or live autonomous harness is claimed. [Technical handoff](https://github.com/svg153/canvas-software-factory/issues/416#issuecomment-7639655065).

Main's clean-checkout desktop test regression (#339) also affected #425; the independent prerequisite #426 was merged after Validate and CodeQL passed. Revalidate #425 against the new base; do not infer success from the prerequisite alone.

## Single bound delivery (pilot)

The approved draft must contain exactly one fresh independent task (title/body, optional id/labels/type task). No adoption of numbered issues, parent/dependency references or audit-ledger substitutions. Do not edit plan or draft after approval, including deferred feedback; record future work in the result report. Materialization reuses the ordinary issue creator with a contract-digest marker and controller-owned round receipt. It persists a pending receipt before creation, then the returned issue number. An ambiguous remote failure blocks retry; operator must reconcile the remote issue before any reset. Concurrent independent controllers and hostile writes to state are outside this pilot. Existing same-title issues block rather than silently adopt.

Only the bound issue may receive an implementation work order. Registration requires that work order, one open PR in the same repository from task/issue-N, exact signed base SHA, and GitHub's closingIssuesReferences containing only the approved issue. The controller reads the live issue title/body and requires exact signed content plus marker; rechecks after extraction. Do not merge or close the issue until review is complete. Native CLI tests still inject synthetic issue/PR metadata. This is intentionally a restrictive pilot, not a general backlog orchestration policy or cryptographic binding of mutable GitHub state. The trusted controller, state and signer must be isolated from the agent. Record a new plan if base or approved work changes; no auto re-signing or bypass. Existing opt-in rounds without a binding need a new round/clean pilot, not automatic migration. Default mode unchanged.
