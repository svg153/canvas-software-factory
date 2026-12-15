// Approved structural intent across Discover → Plan → Grill → Implement → Review (#416).
// Pure module: no network, no CLI, no DOM, no filesystem, no scheduler. Every function
// returns a PLAN or a verdict that a human or an explicitly authorized caller must act
// on; nothing here signs, merges, deletes or rewrites a plan by itself. The signed
// architecture contract (architecture.mjs, #424/#425/#427) remains the single
// orchestrator and the only merge-adjacent gate; this module adds the phase-level
// checks #416 asks for so that the SAME approved intent is discovered, planned,
// grilled, compared and reviewed — without a second orchestrator.
//
// Safety model (#416):
// - Discover is bounded: history windows and candidate lists are capped and a human
//   still selects at most 3 projection IDs (parseProjectionIds, #364). Nothing is
//   auto-selected.
// - Plan declares expected changes and invariant scope over the documented graph/v0
//   (or dag/v0, architecture/v0) extraction schema; the plan digest is a canonical
//   SHA-256 over the exact intent content a signer would approve.
// - Grill requires explicit owner approval bound to the exact plan digest plus a
//   disclosed known-unknowns list; a plan rewritten after approval is stale and can
//   never be silently re-approved (no auto-rewrite). Approval evidence is stored as a
//   bounded work-order record and optionally as a COMPACT versioned Issue Artifact
//   plan (planIssueArtifact, #415) — never raw HTML bytes.
// - Implement compares current vs planned (the required delta) and planned vs built
//   (the verdict); structural comparison has a documented semantic-only blind spot
//   and never claims semantic coverage.
// - Review checks the exact plan digest plus the base/head binding and recorded
//   trusted rules; it is advisory only and never grants merge authority.
// - Specs, functional tests, work orders and merge authority are preserved: this
//   module replaces none of them and clears nothing on its own.

import { createHash } from "node:crypto";
import { topology, compareTopology } from "./architecture.mjs";
import { planIssueArtifact } from "./projection-lifecycle.mjs";

const SHA = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const ID = /^[a-z0-9][a-z0-9-]{0,79}$/;

export const PLAN_VERSION = "sf-structural-intent-plan/v1";
export const MAX_CANDIDATES = 3; // aligned with parseProjectionIds (#364): 1–3 IDs
export const MAX_HISTORY_ROUNDS = 20;
export const MAX_HISTORY_PROJECTIONS = 50;
export const MAX_DEFINITIONS = 50;
export const MAX_INVARIANTS = 50;
export const MAX_KNOWN_UNKNOWNS = 10;
export const MAX_KNOWN_UNKNOWN_CHARS = 500;
export const MAX_OBJECTIVE_CHARS = 8000;
export const MAX_ACTOR_CHARS = 200;
export const MAX_TRUSTED_RULES = 20;
export const MAX_RULE_CHARS = 200;

const NO_AUTO_REWRITE_POLICY =
  "An approved plan is immutable. Any content change produces a new digest, " +
  "invalidates the approval and requires a fresh explicit owner approval; it is " +
  "never rewritten or silently re-bound automatically.";

const SEMANTIC_BLIND_SPOTS = [
  "structural comparison cannot see semantic-only changes (labels, descriptions, business logic)",
  "expected-change detection depends on the extraction schema coverage declared by the projection definition",
];

const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");

// Canonical serialization: object keys sorted, arrays keep order. Two plans with the
// same content produce the same digest regardless of key insertion order; any
// content difference produces a different digest.
function canonical(value) {
  if (value === undefined) return "null";
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().map((k) => JSON.stringify(k) + ":" + canonical(value[k])).join(",") + "}";
  }
  return JSON.stringify(value);
}

export function planDigest(plan) {
  if (!plan || typeof plan !== "object") throw Error("plan must be an object");
  return sha256(canonical(plan));
}

function boundedText(value, max, field) {
  if (typeof value !== "string" || !value.length || value.length > max) throw Error(field + " must be a non-empty bounded string");
  if (/<\s*script|<\s*iframe|javascript:/i.test(value)) throw Error(field + " must not embed executable content");
  return value;
}

// Discover (#416): bounded history window and candidate projections. Deterministic:
// candidates are deduplicated, sorted by ID and capped; history older than the
// window and definitions beyond the cap are reported as `partial`, never silently
// expanded. Nothing is auto-selected: a human picks the final projection IDs.
export function discoverCandidates({ history = [], definitions = [], limit = MAX_CANDIDATES } = {}) {
  if (!Array.isArray(history)) throw Error("history must be an array");
  if (!Array.isArray(definitions)) throw Error("definitions must be an array");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_CANDIDATES) {
    throw Error("limit must be an integer in [1," + MAX_CANDIDATES + "]");
  }
  const window = history.slice(0, MAX_HISTORY_ROUNDS);
  const byId = new Map();
  const note = (id, source, round, status) => {
    const seen = byId.get(id) || { id, sources: new Set(), lastStatus: "unknown", lastRound: null };
    seen.sources.add(source);
    if (round === null || seen.lastRound === null || round >= seen.lastRound) {
      seen.lastRound = round;
      seen.lastStatus = status;
    }
    byId.set(id, seen);
  };
  for (const entry of window) {
    const round = Number.isSafeInteger(entry?.round) ? entry.round : null;
    const projections = Array.isArray(entry?.projections) ? entry.projections.slice(0, MAX_HISTORY_PROJECTIONS) : [];
    for (const p of projections) {
      if (!p || typeof p.id !== "string" || !ID.test(p.id)) continue;
      const status = typeof p.status === "string" && p.status.length <= 100 ? p.status : "unknown";
      note(p.id, "history", round, status);
    }
  }
  for (const d of definitions.slice(0, MAX_DEFINITIONS)) {
    if (!d || typeof d.id !== "string" || !ID.test(d.id)) continue;
    note(d.id, "definition", null, "unknown");
  }
  const all = [...byId.values()]
    .map((c) => ({ id: c.id, sources: [...c.sources].sort(), lastStatus: c.lastStatus, lastRound: c.lastRound }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const candidates = all.slice(0, limit);
  return {
    status: candidates.length ? "ok" : "empty",
    candidates,
    partial: all.length > candidates.length || history.length > MAX_HISTORY_ROUNDS || definitions.length > MAX_DEFINITIONS,
    bounded: {
      historyWindow: MAX_HISTORY_ROUNDS,
      historyProjectionsPerRound: MAX_HISTORY_PROJECTIONS,
      definitions: MAX_DEFINITIONS,
      limit,
    },
    policy: "Candidates are advisory. A human selects at most 3 projection IDs (parseProjectionIds, #364); nothing is auto-selected or auto-approved here.",
  };
}

// #453: derive Discover candidates from the real state.json projection history
// (state.projections, written by the projections adapter in runner/lib/projections.mjs:
// {round,reviews:[{pr,status,projections:[{id,status},...] }]}). Pure: no I/O, no
// network. Advisory only; honest about bounded/partial history since
// state.projections currently holds the current round only.
export function discoverIntentCandidates(state={}, {definitions=[],limit=MAX_CANDIDATES}={}) {
  const history=[];
  for (const p of Array.isArray(state.projections)?state.projections:[]) {
    if (!p || !Array.isArray(p.reviews)) continue;
    const projections=[];
    for (const r of p.reviews) {
      if (r && Array.isArray(r.projections)) projections.push(...r.projections.map(x=>({id:x.id,status:x.status})));
    }
    if (projections.length) history.push({round:Number.isSafeInteger(p.round)?p.round:null,projections});
  }
  const result=discoverCandidates({history,definitions,limit});
  return {...result,provenance:{source:"state.json:projections",rounds:history.length,advisoryOnly:true}};
}

// Plan (#416): expected changes and invariant scope over the documented extraction
// schema. The target must be a complete graph/v0 (or dag/v0, architecture/v0)
// extraction; invariant IDs must exist among the target entities, so an invariant
// can never reference something the plan does not actually declare. Returns a
// fail-closed verdict, never a partially built plan.
export function buildIntentPlan({ objective, projectionId, base, head, target, invariantScope = [], knownUnknowns = [] } = {}) {
  try {
    boundedText(objective, MAX_OBJECTIVE_CHARS, "objective");
    const reasons = [];
    if (typeof projectionId !== "string" || !ID.test(projectionId)) reasons.push("projectionId must match the projection ID pattern");
    if (typeof base !== "string" || !SHA.test(base)) reasons.push("base must be a 40-hex SHA");
    if (typeof head !== "string" || !SHA.test(head)) reasons.push("head must be a 40-hex SHA");
    if (!Array.isArray(invariantScope) || invariantScope.length > MAX_INVARIANTS ||
        invariantScope.some((id) => typeof id !== "string" || !ID.test(id)) ||
        new Set(invariantScope).size !== invariantScope.length) {
      reasons.push("invariantScope must be a bounded list of unique projection IDs");
    }
    if (!Array.isArray(knownUnknowns) || knownUnknowns.length > MAX_KNOWN_UNKNOWNS ||
        knownUnknowns.some((u) => typeof u !== "string" || !u.length || u.length > MAX_KNOWN_UNKNOWN_CHARS)) {
      reasons.push("knownUnknowns must be a bounded list of disclosed non-empty strings");
    }
    if (reasons.length) return { status: "invalid-plan", reasons, planDigest: null };
    let normalized;
    try {
      normalized = topology(target);
    } catch (e) {
      return { status: "invalid-plan", reasons: ["target is not a complete graph/v0 (or dag/v0, architecture/v0) extraction: " + (e?.message || "invalid")], planDigest: null };
    }
    const entityIds = new Set(normalized.entities.map((e) => e.id));
    const unknownInvariants = [...new Set(invariantScope)].filter((id) => !entityIds.has(id)).sort();
    if (unknownInvariants.length) {
      return { status: "invalid-plan", reasons: ["invariantScope ids absent from target: " + unknownInvariants.join(", ")], planDigest: null };
    }
    const plan = {
      version: PLAN_VERSION,
      objective,
      projectionId,
      base,
      head,
      target: normalized,
      invariantScope: [...invariantScope].sort(),
      knownUnknowns,
    };
    const digest = planDigest(plan);
    return {
      status: "planned",
      version: PLAN_VERSION,
      plan,
      planDigest: digest,
      blindSpots: [...SEMANTIC_BLIND_SPOTS],
      policy: "The plan digest binds the exact approved intent. Any later change to plan content produces a different digest and invalidates prior approvals.",
    };
  } catch (e) {
    return { status: "invalid-plan", reasons: [String(e?.message || e)], planDigest: null };
  }
}

// Grill (#416): validate a plan against an explicit owner approval. Fail-closed and
// never an auto-rewrite: approval must name an actor and timestamp, bind the exact
// plan digest, and the plan must disclose its known unknowns. When `currentDigest`
// is supplied (the digest recomputed from the plan bytes as they exist NOW), any
// difference from the approved digest marks the approval stale. On success the
// function returns bounded work-order evidence and, when pr/repo are supplied, a
// COMPACT versioned Issue Artifact plan (planIssueArtifact, #415) — a plan, never a
// publication.
export function grillIntent({ plan, approval, currentDigest = null, pr = null, repo = null, artifactUrl = "", now = new Date() } = {}) {
  // Accept either the buildIntentPlan wrapper ({version, plan, planDigest, ...}) or a
  // bare plan object; the digest always lives on the wrapper/plan root.
  const content = plan && typeof plan === "object" && plan.plan && typeof plan.plan === "object" ? plan.plan : plan;
  if (!content || typeof content !== "object" || content.version !== PLAN_VERSION || !DIGEST.test(plan?.planDigest || "")) {
    return { status: "invalid", stale: true, reasons: ["plan is not a " + PLAN_VERSION + " plan carrying a valid 64-hex digest"], evidence: null, artifactPlan: null, policy: NO_AUTO_REWRITE_POLICY };
  }
  if (!approval || typeof approval !== "object" || Array.isArray(approval)) {
    return { status: "invalid", stale: true, reasons: ["an explicit approval record is required; silence is never approval"], evidence: null, artifactPlan: null, policy: NO_AUTO_REWRITE_POLICY };
  }
  const reasons = [];
  const digestIssues = [];
  if (approval.approved !== true) reasons.push("approval must be explicit (approved: true)");
  if (typeof approval.actor !== "string" || !approval.actor.length || approval.actor.length > MAX_ACTOR_CHARS) reasons.push("approval actor must be a bounded string");
  const at = approval.at instanceof Date ? approval.at : new Date(approval.at);
  if (Number.isNaN(at.getTime())) reasons.push("approval timestamp must be a valid date");
  if (typeof approval.digest !== "string" || !DIGEST.test(approval.digest)) {
    digestIssues.push("approval digest must be a 64-hex SHA-256");
  } else if (approval.digest !== plan.planDigest) {
    digestIssues.push("approval digest does not match the plan digest");
  }
  if (!Array.isArray(content.knownUnknowns) || content.knownUnknowns.some((u) => typeof u !== "string" || !u.length)) {
    reasons.push("the plan must disclose its known unknowns");
  }
  if (currentDigest !== null && (typeof currentDigest !== "string" || !DIGEST.test(currentDigest) || currentDigest !== plan.planDigest)) {
    digestIssues.push("plan content changed after approval; the approval is stale");
  }
  if (reasons.length || digestIssues.length) {
    return {
      status: digestIssues.length ? "digest-mismatch" : "rejected",
      stale: digestIssues.length > 0,
      reasons: [...reasons, ...digestIssues],
      evidence: null,
      artifactPlan: null,
      policy: NO_AUTO_REWRITE_POLICY,
    };
  }
  const evidence = {
    kind: "structural-intent-approval",
    version: PLAN_VERSION,
    planDigest: plan.planDigest,
    actor: approval.actor,
    at: at.toISOString(),
    projectionId: content.projectionId,
    base: content.base,
    head: content.head,
    knownUnknowns: content.knownUnknowns.length,
    invariantScope: Array.isArray(content.invariantScope) ? content.invariantScope.length : 0,
  };
  let artifactPlan = null;
  if (pr !== null || repo !== null || artifactUrl) {
    try {
      artifactPlan = planIssueArtifact({
        pr,
        repo,
        htmlArtifactUrl: artifactUrl,
        binding: { base: content.base, head: content.head },
        summary: [
          "Approved structural intent (" + PLAN_VERSION + ").",
          "Plan digest: " + plan.planDigest,
          "Projection: " + content.projectionId + " · invariant scope: " + (Array.isArray(content.invariantScope) ? content.invariantScope.length : 0) + " entities.",
          "Known unknowns disclosed: " + content.knownUnknowns.length + ".",
          "Owner approval: " + approval.actor + " at " + at.toISOString() + ".",
          NO_AUTO_REWRITE_POLICY,
        ].join("\n"),
        now,
      });
    } catch (e) {
      return { status: "invalid", stale: false, reasons: ["artifact plan inputs invalid: " + String(e?.message || e)], evidence: null, artifactPlan: null, policy: NO_AUTO_REWRITE_POLICY };
    }
  }
  return { status: "approved", stale: false, reasons: [], evidence, artifactPlan, policy: NO_AUTO_REWRITE_POLICY };
}

function safeCompare(target, actual) {
  try {
    return { ...compareTopology(target, actual), complete: true };
  } catch (e) {
    return { status: "incomplete", count: null, changes: [], complete: false, reason: String(e?.message || e) };
  }
}

// Invariant scope check (#416 negative rule): every declared invariant entity ID
// must still exist with the same kind in the built graph. Unlike compareTopology
// (whose change list is capped for review display), this scan is exhaustive over
// the declared scope, so a violation can never hide beyond the display cap.
export function checkInvariantScope(plannedTarget, built, invariantScope = []) {
  try {
    const a = topology(plannedTarget);
    const b = topology(built);
    if (a.schema !== b.schema) {
      return { status: "incomplete", violations: [], reason: "architecture schema changed between planned and built" };
    }
    const before = new Map(a.entities.map((e) => [e.id, e]));
    const after = new Map(b.entities.map((e) => [e.id, e]));
    const violations = [...new Set(invariantScope)].sort()
      .filter((id) => {
        const l = before.get(id);
        const r = after.get(id);
        return !l || !r || l.kind !== r.kind;
      })
      .map((id) => ({ id, status: before.has(id) ? (after.has(id) ? "modified" : "removed") : "not-in-planned-target" }));
    return { status: violations.length ? "violated" : "preserved", violations };
  } catch (e) {
    return { status: "incomplete", violations: [], reason: String(e?.message || e) };
  }
}

// Implement (#416): compare current vs planned (the delta the implementation owes)
// and planned vs built (the verdict). `currentVsPlanned` is informational: a
// non-empty delta there is the expected work, not a failure. The verdict comes from
// planned-vs-built plus the invariant scope. Any unparseable or incomplete graph
// yields "incomplete" — never a false clear. Advisory only; no merge authority.
export function compareIntent({ current, planned, built }) {
  // Accept the buildIntentPlan wrapper or a bare plan object (same rule as grillIntent).
  const content = planned && typeof planned === "object" && planned.plan && typeof planned.plan === "object" ? planned.plan : planned;
  if (!content || typeof content !== "object" || content.version !== PLAN_VERSION || !content.target) {
    return { status: "incomplete", reason: "planned must be a " + PLAN_VERSION + " plan produced by buildIntentPlan", currentVsPlanned: null, plannedVsBuilt: null, invariants: null };
  }
  const currentVsPlanned = safeCompare(content.target, current);
  const plannedVsBuilt = safeCompare(content.target, built);
  const invariants = checkInvariantScope(content.target, built, Array.isArray(content.invariantScope) ? content.invariantScope : []);
  const incomplete = !currentVsPlanned.complete || !plannedVsBuilt.complete || invariants.status === "incomplete";
  const status = incomplete
    ? "incomplete"
    : plannedVsBuilt.status === "topology-match" && invariants.status === "preserved" ? "match" : "deviation";
  return {
    status,
    requiredDeltaCount: currentVsPlanned.complete ? currentVsPlanned.count : null,
    currentVsPlanned,
    plannedVsBuilt,
    invariants,
    blindSpots: [...SEMANTIC_BLIND_SPOTS],
    advisoryOnly: true,
    policy: "Structural comparison only. Semantic-only rewrites are a documented blind spot; specs, functional tests and code review still decide correctness.",
  };
}

// Review (#416): the exact approved plan digest plus the base/head binding and
// recorded trusted rules. Fail-closed: any missing, malformed or differing input
// blocks. The result is advisory and explicitly never merge authority — merging
// stays with the human/CI path exactly as before (#416: preserve merge authority).
export function reviewIntent({ planDigest, observedDigest, base, head, trustedRules = [] } = {}) {
  const reasons = [];
  if (typeof planDigest !== "string" || !DIGEST.test(planDigest)) reasons.push("approved plan digest must be a 64-hex SHA-256");
  if (typeof observedDigest !== "string" || !DIGEST.test(observedDigest)) reasons.push("observed plan digest must be a 64-hex SHA-256");
  else if (planDigest !== observedDigest) reasons.push("observed plan digest differs from the approved digest; review is bound to the exact approved plan");
  if (typeof base !== "string" || !SHA.test(base)) reasons.push("base must be a 40-hex SHA");
  if (typeof head !== "string" || !SHA.test(head)) reasons.push("head must be a 40-hex SHA");
  if (!Array.isArray(trustedRules) || !trustedRules.length) reasons.push("at least one trusted rule must be recorded");
  else if (trustedRules.length > MAX_TRUSTED_RULES || trustedRules.some((r) => typeof r !== "string" || !r.length || r.length > MAX_RULE_CHARS)) {
    reasons.push("trustedRules must be a bounded list of non-empty strings");
  }
  return {
    status: reasons.length ? "blocked" : "approved",
    reasons,
    advisoryOnly: true,
    mergeAuthority: "external",
    policy: "Review verifies the exact approved plan digest, the base/head binding and recorded trusted rules. It is advisory: specs, functional tests, work orders and merge authority are preserved and exercised outside this module.",
  };
}