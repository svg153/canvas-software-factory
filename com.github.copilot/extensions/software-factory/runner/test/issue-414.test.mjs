// Issue #414 acceptance tests: reviewer-first Canvas evidence panel. Pure
// validation (projection-evidence.mjs), dry-run evidence binding and safe
// rendering (external links only, never executed under the Canvas origin).
import test from "node:test";
import assert from "node:assert/strict";

import {
  normalizeEvidenceUrl,
  parseExpiresAt,
  evaluateEvidenceFreshness,
  parseEvidenceArtifact,
  EXPIRING_WINDOW_MS,
  MAX_EVIDENCE_ARTIFACT_BYTES,
} from "../lib/projection-evidence.mjs";
import { parseDryRunArgs, runDryRun } from "../../../../../tools/projections-dry-run.mjs";
import { renderEvidenceArtifact, renderState } from "../../ui.mjs";

const repo = "example/test";
const base = "a".repeat(40);
const head = "b".repeat(40);
const htmlUrl = "https://github.com/example/test/actions/runs/1/artifacts/2";
const pngUrl = "https://github.com/example/test/actions/runs/1/artifacts/3";
const now = new Date("2026-12-12T12:00:00Z");

const artifactDoc = (overrides = {}) => ({
  schemaVersion: "projections-dry-run/v1",
  mode: "stub",
  generatedAt: "2026-12-12T10:00:00.000Z",
  advisoryOnly: true,
  repo,
  pr: 414,
  ids: ["factory-ci"],
  reviews: [
    {
      repo,
      pr: 414,
      base,
      head,
      status: "findings",
      projections: [
        {
          id: "factory-ci",
          status: "findings",
          before: 3,
          after: 4,
          notices: 0,
          counts: { added: 0, removed: 0, modified: 1 },
          sample: [{ status: "modified", id: "job:deploy" }],
        },
      ],
    },
  ],
  evidence: {
    htmlArtifactUrl: htmlUrl,
    pngFallbackUrl: pngUrl,
    expiresAt: "2027-01-15T00:00:00Z",
  },
  ...overrides,
});

// --- URL / expiry validation -------------------------------------------------

test("normalizeEvidenceUrl accepts https github.com and rejects everything else", () => {
  assert.equal(normalizeEvidenceUrl(htmlUrl), htmlUrl);
  for (const bad of [
    "http://github.com/x", // not https
    "https://github.com.evil.io/x", // typosquat host
    "https://evil.com/" + htmlUrl.slice(20), // other host
    "javascript:alert(1)", // executable scheme
    "https://user:pass@github.com/x", // embedded credentials
    "https://github.com/", // no concrete resource
    "", // empty
    "not a url",
    "https://github.com/" + "a".repeat(600), // too long
  ]) {
    assert.throws(() => normalizeEvidenceUrl(bad), Error, "should reject: " + bad);
  }
});

test("evaluateEvidenceFreshness classifies current/expiring/expired/unknown", () => {
  assert.equal(evaluateEvidenceFreshness({ now }).state, "unknown");
  assert.equal(evaluateEvidenceFreshness({ expiresAt: "2027-01-15T00:00:00Z", now }).state, "current");
  assert.equal(evaluateEvidenceFreshness({ expiresAt: "2026-12-11T12:00:00Z", now }).state, "expired");
  const justInside = new Date(now.getTime() + EXPIRING_WINDOW_MS - 60_000).toISOString();
  assert.equal(evaluateEvidenceFreshness({ expiresAt: justInside, now }).state, "expiring");
  const boundary = new Date(now.getTime() + EXPIRING_WINDOW_MS).toISOString();
  assert.equal(evaluateEvidenceFreshness({ expiresAt: boundary, now }).state, "current");
  assert.throws(() => parseExpiresAt("nope"), /valid date/);
});

// --- Artifact parsing ---------------------------------------------------------

test("parseEvidenceArtifact validates schema, SHA binding, URLs and freshness", () => {
  const parsed = parseEvidenceArtifact(JSON.stringify(artifactDoc()), { now });
  assert.equal(parsed.schemaVersion, "projections-dry-run/v1");
  assert.equal(parsed.reviews.length, 1);
  assert.equal(parsed.reviews[0].base, base);
  assert.equal(parsed.reviews[0].head, head);
  assert.equal(parsed.reviews[0].status, "findings");
  assert.equal(parsed.reviews[0].projections[0].counts.modified, 1);
  assert.equal(parsed.evidence.htmlArtifactUrl, htmlUrl);
  assert.equal(parsed.evidence.pngFallbackUrl, pngUrl);
  assert.equal(parsed.evidence.freshness.state, "current");
});

test("parseEvidenceArtifact rejects invalid artifacts explicitly", () => {
  assert.throws(() => parseEvidenceArtifact("not json", { now }), /valid JSON/);
  assert.throws(() => parseEvidenceArtifact("", { now }), /non-empty/);
  assert.throws(
    () => parseEvidenceArtifact(JSON.stringify(artifactDoc({ schemaVersion: "other/v9" })), { now }),
    /schemaVersion/,
  );
  assert.throws(
    () => parseEvidenceArtifact(JSON.stringify(artifactDoc({ reviews: [] })), { now }),
    /at least one review/,
  );
  assert.throws(
    () =>
      parseEvidenceArtifact(
        JSON.stringify(artifactDoc({ reviews: [{ ...artifactDoc().reviews[0], head: "zz".repeat(20) }] })),
        { now },
      ),
    /40-hex/,
  );
  assert.throws(
    () =>
      parseEvidenceArtifact(
        JSON.stringify(artifactDoc({ evidence: { htmlArtifactUrl: "http://github.com/x/y" } })),
        { now },
      ),
    /https/,
  );
  assert.throws(
    () => parseEvidenceArtifact(JSON.stringify({ x: "y".repeat(MAX_EVIDENCE_ARTIFACT_BYTES) }), { now }),
    /bounded size/,
  );
});

test("expired evidence is reported as expired, never as current", () => {
  const doc = artifactDoc({ evidence: { htmlArtifactUrl: htmlUrl, expiresAt: "2026-12-01T00:00:00Z" } });
  const parsed = parseEvidenceArtifact(JSON.stringify(doc), { now });
  assert.equal(parsed.evidence.freshness.state, "expired");
});

// --- Dry-run harness binding (#414 flags) ------------------------------------

test("parseDryRunArgs validates and normalizes evidence flags", () => {
  const opts = parseDryRunArgs([
    "--repo", repo, "--pr", "414",
    "--artifact-url", htmlUrl,
    "--png-url", pngUrl,
    "--expires-at", "2027-01-15T00:00:00Z",
  ]);
  assert.equal(opts.artifactUrl, htmlUrl);
  assert.equal(opts.pngUrl, pngUrl);
  assert.equal(opts.expiresAt, "2027-01-15T00:00:00.000Z");
  assert.throws(
    () => parseDryRunArgs(["--repo", repo, "--pr", "414", "--artifact-url", "https://evil.com/x"]),
    /github\.com/,
  );
  assert.throws(
    () => parseDryRunArgs(["--repo", repo, "--pr", "414", "--expires-at", "yesterday"]),
    /valid date/,
  );
});

const pull = { base: { sha: base, repo: { full_name: repo } }, head: { sha: head } };
const snap = (entities) => ({ extraction: { entities, relationships: [] } });
const stubFixture = {
  pull,
  version: "projections 0.4.0",
  comparisons: {
    "factory-ci": {
      format: "projections.comparison",
      before: snap([{ id: "job:build" }]),
      after: snap([{ id: "job:deploy", permissions: "write" }]),
      comparison: { changes: [{ id: "job:deploy", status: "modified" }] },
    },
  },
};

test("runDryRun binds published evidence URLs to the observed SHA pair", async () => {
  const { artifact, serialized, exitCode } = await runDryRun({
    repo,
    pr: 414,
    ids: ["factory-ci"],
    fixture: stubFixture,
    artifactUrl: htmlUrl,
    pngUrl,
    expiresAt: "2027-01-15T00:00:00.000Z",
  });
  assert.equal(exitCode, 0);
  assert.equal(artifact.evidence.htmlArtifactUrl, htmlUrl);
  assert.equal(artifact.evidence.pngFallbackUrl, pngUrl);
  assert.equal(artifact.evidence.delivery, "external-link-only");
  assert.equal(artifact.evidence.freshness.state, "current");
  assert.deepEqual(artifact.evidence.binding, { base, head });
  // The harness never embeds the downloaded HTML or raw extraction payloads.
  assert.ok(!serialized.includes("<script"));
  assert.ok(!serialized.includes('"entities"'));
});

test("runDryRun without evidence flags keeps evidence null (no fabricated links)", async () => {
  const { artifact } = await runDryRun({ repo, pr: 414, ids: ["factory-ci"], fixture: stubFixture });
  assert.equal(artifact.evidence, null);
});

// --- Canvas rendering (safe, external links only) ------------------------------

class El {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.className = "";
    this.attrs = {};
    this._text = "";
    this.innerHTMLSet = false;
  }
  get textContent() {
    return this._text + this.children.map((c) => c.textContent).join("");
  }
  set textContent(v) {
    this._text = String(v);
    this.children = [];
  }
  set innerHTML(_v) {
    this.innerHTMLSet = true;
  }
  appendChild(c) {
    this.children.push(c);
  }
  replaceChildren() {
    this.children = [];
    this._text = "";
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
    if (k === "class") this.className = String(v);
  }
  addEventListener(k, fn) {
    (this.listeners ||= {})[k] = fn;
  }
}
function fakeDoc() {
  const els = {};
  return {
    els,
    getElementById(id) {
      return (els[id] ||= new El("div"));
    },
    createElement(tag) {
      return new El(tag);
    },
    createElementNS(ns, tag) {
      const e = new El(tag);
      e.ns = ns;
      return e;
    },
  };
}
function collectAnchors(node, out = []) {
  if (node.tag === "a") out.push(node);
  for (const c of node.children || []) collectAnchors(c, out);
  return out;
}

test("renderEvidenceArtifact shows SHA binding, coverage, external links and expiry", () => {
  const doc = fakeDoc();
  const result = renderEvidenceArtifact(JSON.stringify(artifactDoc()), doc);
  assert.equal(result.ok, true);
  const host = doc.els.evidenceArtifact;
  const text = host.textContent;
  assert.match(text, /PR #414/);
  assert.match(text, /findings/);
  assert.match(text, /factory-ci/);
  assert.match(text, /cobertura 3→4 entidades/);
  assert.match(text, new RegExp(base.slice(0, 12) + "\\.\\." + head.slice(0, 12)));
  assert.match(text, /Vigente hasta 2027-01-15/);
  const anchors = collectAnchors(host);
  assert.equal(anchors.length, 2);
  for (const a of anchors) {
    assert.equal(a.target, "_blank");
    assert.equal(a.rel, "noopener noreferrer");
    assert.match(a.href, /^https:\/\/github\.com\//);
  }
  assert.equal(anchors[0].href, htmlUrl);
  assert.equal(anchors[1].href, pngUrl);
  // Never injects HTML: no innerHTML anywhere in the panel.
  assert.equal(host.innerHTMLSet, false);
});

test("renderEvidenceArtifact flags expired evidence and rejects invalid input", () => {
  const doc = fakeDoc();
  const expired = artifactDoc({ evidence: { htmlArtifactUrl: htmlUrl, expiresAt: "2026-12-01T00:00:00Z" } });
  const result = renderEvidenceArtifact(JSON.stringify(expired), doc);
  assert.equal(result.ok, true);
  assert.match(doc.els.evidenceArtifact.textContent, /CADUCADA/);

  const bad = fakeDoc();
  const failure = renderEvidenceArtifact("{oops", bad);
  assert.equal(failure.ok, false);
  assert.match(bad.els.evidenceArtifact.textContent, /no válido/);
  assert.equal(collectAnchors(bad.els.evidenceArtifact).length, 0);
});

test("renderEvidenceArtifact without published URL asks CI instead of fabricating a link", () => {
  const doc = fakeDoc();
  const docNoLinks = artifactDoc({ evidence: undefined });
  const result = renderEvidenceArtifact(JSON.stringify(docNoLinks), doc);
  assert.equal(result.ok, true);
  assert.match(doc.els.evidenceArtifact.textContent, /no incluye URL/);
  assert.equal(collectAnchors(doc.els.evidenceArtifact).length, 0);
  assert.match(doc.els.evidenceArtifact.textContent, /Sin caducidad declarada/);
});

test("renderState surfaces runner-attached evidence as external links only", () => {
  const doc = fakeDoc();
  const state = {
    phase: "review",
    round: 1,
    max_rounds: 3,
    tasks: [],
    issues: [],
    projections: {
      round: 1,
      reviews: [
        {
          repo,
          pr: 414,
          base,
          head,
          status: "no-structural-change",
          projections: [],
          evidence: {
            htmlArtifactUrl: htmlUrl,
            pngFallbackUrl: "http://insecure.example/x.png",
            freshness: { state: "expired", expiresAt: "2026-12-01T00:00:00Z" },
          },
        },
      ],
    },
  };
  assert.doesNotThrow(() => renderState(state, doc, null));
  const anchors = collectAnchors(doc.els.projectionsEvidence);
  // PR link + valid https github.com evidence link; the insecure PNG URL is dropped.
  assert.equal(anchors.length, 2);
  assert.ok(anchors.some((a) => a.href === htmlUrl));
  assert.ok(anchors.some((a) => a.href === "https://github.com/example/test/pull/414"));
  assert.ok(!anchors.some((a) => a.href.includes("insecure.example")));
  for (const a of anchors) {
    assert.equal(a.target, "_blank");
    assert.equal(a.rel, "noopener noreferrer");
  }
  assert.match(doc.els.projectionsEvidence.textContent, /CADUCADA/);
});