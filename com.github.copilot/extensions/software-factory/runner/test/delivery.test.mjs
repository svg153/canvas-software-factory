// #174 (GF-06): evidencia de entrega — solo un merge verificado en la rama
// objetivo libera dependencias. Estos tests fijan la clasificación pura, la
// lectura inyectable y la integración con depSatisfied.
import test from "node:test";
import assert from "node:assert/strict";
import {
  parseIssueDelivery,
  parsePrDelivery,
  classifyDelivery,
  deliverySatisfies,
  readIssueDelivery,
  selectDeliveryTargets,
  refreshDeliveryEvidence,
  isNonCodeIssue,
  DELIVERY_STATES,
} from "../lib/delivery.mjs";
import { depSatisfied } from "../lib/graph.mjs";

const json = (v) => JSON.stringify(v);

test("parseIssueDelivery normaliza estado y referencias de cierre", () => {
  const p = parseIssueDelivery(
    json({
      state: "CLOSED",
      stateReason: "completed",
      closedByPullRequestsReferences: [{ number: 42 }, { number: "43" }, { number: 42 }, {}],
    }),
  );
  assert.equal(p.state, "closed");
  assert.equal(p.stateReason, "completed");
  assert.deepEqual(p.prNumbers, [42, 43]);
  assert.deepEqual(parseIssueDelivery("no-json"), {
    state: null,
    stateReason: null,
    prNumbers: [],
  });
});

test("parsePrDelivery reconoce merged por mergedAt y por state", () => {
  const a = parsePrDelivery(
    json({
      number: 7,
      state: "MERGED",
      mergedAt: null,
      baseRefName: "main",
      mergeCommit: "abc1234",
    }),
  );
  assert.equal(a.state, "MERGED");
  const b = parsePrDelivery(json({ number: 8, state: "OPEN", mergedAt: "2026-01-01T00:00:00Z" }));
  assert.equal(b.state, "MERGED");
  assert.equal(parsePrDelivery("{bad"), null);
});

test("classifyDelivery: merge en la base objetivo es merged (verified según integración)", () => {
  const issue = { state: "closed", stateReason: "completed" };
  const prs = [{ number: 9, state: "MERGED", baseRefName: "main", mergeCommit: "deadbee" }];
  const ok = classifyDelivery({ issue, prs, targetBase: "main", contained: true });
  assert.equal(ok.state, "merged");
  assert.equal(ok.verified, true);
  const unverified = classifyDelivery({ issue, prs, targetBase: "main", contained: null });
  assert.equal(unverified.state, "merged");
  assert.equal(unverified.verified, false);
  const notIntegrated = classifyDelivery({ issue, prs, targetBase: "main", contained: false });
  assert.equal(notIntegrated.state, "failed");
});

test("classifyDelivery: merge en otra base bloquea; PR cerrado sin merge falla", () => {
  const issue = { state: "open", stateReason: null };
  const wrongBase = classifyDelivery({
    issue,
    prs: [{ number: 1, state: "MERGED", baseRefName: "release" }],
    targetBase: "main",
  });
  assert.equal(wrongBase.state, "blocked");
  const closedUnmerged = classifyDelivery({
    issue: { state: "closed", stateReason: "not_planned" },
    prs: [{ number: 2, state: "CLOSED" }],
    targetBase: "main",
  });
  assert.equal(closedUnmerged.state, "failed");
});

test("classifyDelivery: abierta sin PR es implemented; con PR abierto es waiting", () => {
  const issue = { state: "open", stateReason: null };
  assert.equal(classifyDelivery({ issue, prs: [] }).state, "implemented");
  assert.equal(classifyDelivery({ issue, prs: [{ number: 3, state: "OPEN" }] }).state, "waiting");
});

test("classifyDelivery: cerrada sin merge nunca libera (bloquea)", () => {
  const r = classifyDelivery({
    issue: { state: "closed", stateReason: "completed" },
    prs: [],
    targetBase: "main",
  });
  assert.equal(r.state, "blocked");
  assert.equal(deliverySatisfies(r), false);
});

test("classifyDelivery: no-code cerrada completed cuenta como entrega sin PR", () => {
  const r = classifyDelivery({
    issue: { state: "closed", stateReason: "completed" },
    prs: [],
    nonCode: true,
  });
  assert.equal(r.state, "merged");
  assert.equal(r.verified, true);
  assert.equal(deliverySatisfies(r), true);
});

test("readIssueDelivery usa gh inyectado y verifica integración", async () => {
  const calls = [];
  const runGh = async (args) => {
    calls.push(args.join(" "));
    if (args[0] === "issue") {
      return json({
        state: "CLOSED",
        stateReason: "completed",
        closedByPullRequestsReferences: [{ number: 55 }],
      });
    }
    if (args[0] === "pr")
      return json({
        number: 55,
        state: "MERGED",
        mergedAt: "2026-12-01T00:00:00Z",
        baseRefName: "main",
        mergeCommit: "cafebabe",
      });
    throw new Error("inesperado");
  };
  const ev = await readIssueDelivery("o/r", 10, {
    runGh,
    targetBase: "main",
    checkContained: async (sha) => sha === "cafebabe",
  });
  assert.equal(ev.state, "merged");
  assert.equal(ev.verified, true);
  assert.equal(ev.pr, 55);
  assert.equal(calls.length, 2);
});

test("readIssueDelivery degrada a unknown (fail-closed) si gh falla", async () => {
  const ev = await readIssueDelivery("o/r", 11, {
    runGh: async () => {
      throw new Error("API caída");
    },
  });
  assert.equal(ev.state, "unknown");
  assert.equal(deliverySatisfies(ev), false);
});

test("readIssueDelivery: un false verificable gana a un null no verificable (fail-closed)", async () => {
  const runGh = async (args) => {
    if (args[0] === "issue") {
      return json({
        state: "CLOSED",
        stateReason: "completed",
        closedByPullRequestsReferences: [{ number: 70 }, { number: 71 }],
      });
    }
    const n = Number(args[2]);
    return json({
      number: n,
      state: "MERGED",
      mergedAt: "2026-12-01T00:00:00Z",
      baseRefName: "main",
      mergeCommit: n === 70 ? "aaaaaaa" : "bbbbbbb",
    });
  };
  // false primero, null después
  const a = await readIssueDelivery("o/r", 12, {
    runGh,
    targetBase: "main",
    checkContained: async (sha) => (sha === "aaaaaaa" ? false : null),
  });
  assert.equal(a.state, "failed", "un merge no integrado no puede quedar enmascarado por null");
  // null primero, false después
  const b = await readIssueDelivery("o/r", 12, {
    runGh,
    targetBase: "main",
    checkContained: async (sha) => (sha === "bbbbbbb" ? false : null),
  });
  assert.equal(b.state, "failed");
});

test("refreshDeliveryEvidence cuenta notas y actualiza si cambia el motivo", async () => {
  const state = {
    issues: [
      { number: 1, depends_on: [2] },
      { number: 2, depends_on: [] },
    ],
  };
  const notes = [];
  const runGh = async (args) => {
    if (args[0] === "issue") {
      return json({ state: "OPEN", stateReason: null, closedByPullRequestsReferences: [] });
    }
    return "{}";
  };
  const first = await refreshDeliveryEvidence(state, {
    slug: "o/r",
    runGh,
    onNote: (m) => notes.push(m),
    now: () => "2026-12-08T00:00:00Z",
  });
  assert.equal(first.noted, 0, "implemented no genera nota");
  // Falla la API ⇒ unknown ⇒ nota + cambio de motivo.
  state.issues[1].delivery = { state: "blocked", reason: "cerrada sin merge verificado" };
  const second = await refreshDeliveryEvidence(state, {
    slug: "o/r",
    runGh: async () => {
      throw new Error("API caída");
    },
    onNote: (m) => notes.push(m),
    now: () => "2026-12-08T00:00:01Z",
  });
  assert.equal(second.noted, 1);
  assert.equal(state.issues[1].delivery.state, "unknown");
  assert.match(state.issues[1].delivery.reason, /API caída/);
});

test("selectDeliveryTargets solo incluye issues referenciadas como dependencia", () => {
  const issues = [
    { number: 1, depends_on: [2] },
    { number: 2, depends_on: [] },
    { number: 3, depends_on: [] },
  ];
  assert.deepEqual(
    selectDeliveryTargets(issues).map((i) => i.number),
    [2],
  );
});

test("refreshDeliveryEvidence persiste evidencia y cuenta por estado", async () => {
  const state = {
    issues: [
      { number: 1, depends_on: [2] },
      { number: 2, depends_on: [] },
    ],
  };
  const runGh = async (args) => {
    if (args[0] === "issue") {
      return json({
        state: "CLOSED",
        stateReason: "completed",
        closedByPullRequestsReferences: [{ number: 20 }],
      });
    }
    return json({
      number: 20,
      state: "MERGED",
      mergedAt: "2026-12-01T00:00:00Z",
      baseRefName: "main",
      mergeCommit: "abc1234",
    });
  };
  const res = await refreshDeliveryEvidence(state, {
    slug: "o/r",
    runGh,
    targetBase: "main",
    checkContained: async () => true,
    now: () => "2026-12-07T00:00:00Z",
  });
  assert.equal(res.checked, 1);
  assert.equal(res.changed, 1);
  assert.equal(res.tally.merged, 1);
  assert.equal(state.issues[1].delivery.state, "merged");
  assert.equal(state.issues[1].delivery.checked_at, "2026-12-07T00:00:00Z");
  assert.equal(state.issues[0].delivery, undefined);
});

test("refreshDeliveryEvidence: TTL reutiliza evidencia fresca y se salta las llamadas gh (#331)", async () => {
  const fresh = new Date(Date.now() - 5_000).toISOString();
  const stale = new Date(Date.now() - 600_000).toISOString();
  const state = {
    issues: [
      { number: 1, depends_on: [2, 3] },
      { number: 2, depends_on: [], delivery: { state: "merged", checked_at: fresh } },
      { number: 3, depends_on: [], delivery: { state: "waiting", checked_at: stale } },
    ],
  };
  let calls = 0;
  const runGh = async () => {
    calls += 1;
    return json({ state: "OPEN", stateReason: null, closedByPullRequestsReferences: [] });
  };
  const res = await refreshDeliveryEvidence(state, {
    slug: "o/r",
    runGh,
    maxAgeMs: 90_000,
    now: () => "2026-12-08T00:00:00Z",
  });
  assert.equal(res.targets, 2, "ambas son objetivo de dependencia");
  assert.equal(res.skipped, 1, "#2 tenía evidencia fresca");
  assert.equal(res.checked, 1, "solo se relee la obsoleta");
  assert.equal(calls, 1, "una única llamada a gh");
  // La evidencia fresca se conserva y no se reestampa.
  assert.equal(state.issues[1].delivery.state, "merged");
  assert.equal(state.issues[1].delivery.checked_at, fresh);
  // Con maxAgeMs=0 (por defecto) se relee siempre: sin caché implícita.
  calls = 0;
  const again = await refreshDeliveryEvidence(state, { slug: "o/r", runGh });
  assert.equal(again.skipped, 0);
  assert.equal(calls, 2);
});

test("refreshDeliveryEvidence: procesa objetivos en paralelo acotado (#331)", async () => {
  const issues = [{ number: 1, depends_on: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11] }];
  for (let n = 2; n <= 11; n++) issues.push({ number: n, depends_on: [] });
  let active = 0;
  let peak = 0;
  const runGh = async () => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 10));
    active -= 1;
    return json({ state: "OPEN", stateReason: null, closedByPullRequestsReferences: [] });
  };
  const res = await refreshDeliveryEvidence(issues.length && { issues }, {
    slug: "o/r",
    runGh,
    concurrency: 4,
    now: () => "2026-12-08T00:00:00Z",
  });
  assert.equal(res.checked, 10);
  assert.ok(peak > 1, `serializado: pico ${peak}`);
  assert.ok(peak <= 4, `excede el límite: pico ${peak}`);
});

test("depSatisfied: la evidencia manda sobre la tarea local (#174)", () => {
  const base = { tasks: [{ phase: "implement", status: "done", issue: { number: 2 } }] };
  assert.equal(depSatisfied({ ...base, issues: [{ number: 2 }] }, 2), true);
  assert.equal(
    depSatisfied({ ...base, issues: [{ number: 2, delivery: { state: "waiting" } }] }, 2),
    false,
  );
  assert.equal(
    depSatisfied({ ...base, issues: [{ number: 2, delivery: { state: "blocked" } }] }, 2),
    false,
  );
  assert.equal(
    depSatisfied({ ...base, issues: [{ number: 2, delivery: { state: "merged" } }] }, 2),
    true,
  );
  assert.equal(depSatisfied({ ...base, issues: [] }, 2), true);
});

test("DELIVERY_STATES es la lista cerrada de estados", () => {
  assert.deepEqual([...DELIVERY_STATES].sort(), [
    "blocked",
    "failed",
    "implemented",
    "merged",
    "unknown",
    "waiting",
  ]);
});

test("isNonCodeIssue detecta flag y etiquetas", () => {
  assert.equal(isNonCodeIssue({ non_code: true }), true);
  assert.equal(isNonCodeIssue({ labels: ["Documentation"] }), true);
  assert.equal(isNonCodeIssue({ labels: [{ name: "docs" }] }), true);
  assert.equal(isNonCodeIssue({ labels: ["bug"] }), false);
  assert.equal(isNonCodeIssue(null), false);
});
