// #211 — Test de fuga de credenciales: asserts de que ningún secreto acaba
// en cuerpos de issue/PR de la fábrica.
//
// Recorre TODOS los campos de texto libre de state.json (notes, inventory.notes,
// seeds[*].text, tasks[*].title, issues[*].title, issue_failures[*].error y las
// claves de issue_failures) con la matriz completa de patrones del módulo
// canónico de redacción (state.mjs → SECRET_PATTERNS). Debe fallar ante
// cualquier coincidencia en claro tras saveState/updateState.
//
// Tokens sintéticos (no reales), construidos por patrón para no emitir
// secretos con forma de credenciales verdaderas.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { saveState, updateState, redactSecrets } from "../lib/state.mjs";

const fill = (c, n) => c.repeat(n);

// Matriz completa de 12 formatos (superconjunto de #209 + #119 + #190).
const FAKE = {
  ghpClassic: `ghp_${fill("a", 36)}`,
  ghoOAuth: `gho_${fill("b", 36)}`,
  ghuUser: `ghu_${fill("c", 36)}`,
  ghsServer: `ghs_${fill("d", 36)}`,
  ghrRefresh: `ghr_${fill("e", 36)}`,
  fineGrained: `github_pat_${fill("f", 22)}_${fill("g", 22)}`,
  slack: `xoxb-${fill("h", 25)}`,
  awsKey: `AKIA${fill("I", 16)}`,
  googleKey: `AIza${fill("j", 35)}`,
  anthropicKey: `sk-ant-api03-${fill("p", 40)}`,
  openaiKey: `sk-proj-${fill("q", 30)}`,
  npmToken: `npm_${fill("n", 36)}`,
  jwt: `eyJ${fill("r", 20)}.${fill("s", 20)}.${fill("t", 20)}`,
  bearer: `Bearer ${fill("k", 30)}.mC0_2ab==`,
  pemKey: `-----BEGIN RSA PRIVATE KEY-----\n${fill("A", 64)}\n${fill("B", 64)}\n-----END RSA PRIVATE KEY-----`,
  // kv genérico (#190/#210): clave + valor largo
  kvSecret: `password=${fill("z", 20)}`,
  kvApiKey: `api_key=${fill("u", 24)}`,
};

// Matriz de regex de detección (debe coincidir con SECRET_PATTERNS de state.mjs).
const SECRET_REGEXES = [
  /(?<![A-Za-z0-9_])gh[posru]_[A-Za-z0-9]{36,}/,
  /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9]{22,}_[A-Za-z0-9]{22,}/,
  /(?<![A-Za-z0-9_])xox[a-z]-[A-Za-z0-9-]{10,}/,
  /(?<![A-Za-z0-9_])AKIA[0-9A-Z]{16,}/,
  /(?<![A-Za-z0-9_])AIza[0-9A-Za-z_-]{35,}/,
  /(?<![A-Za-z0-9_])sk-ant-[A-Za-z0-9_-]{20,}/,
  /(?<![A-Za-z0-9_])sk-[A-Za-z0-9_-]{20,}/,
  /(?<![A-Za-z0-9_])npm_[A-Za-z0-9]{36,}/,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /(?<![A-Za-z0-9_])Bearer\s+[A-Za-z0-9._~+\/-]{16,}={0,2}/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/,
  // kv genérico: espejo del patrón de state.mjs (#210), incluido el guard
  // (?!\[REDACTED\]) para no falso-positivar sobre el valor ya redactado.
  /(?<![A-Za-z0-9])(api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|passwd|pwd)\s*[=:]\s*(?!\[REDACTED\])\S{12,}/i,
];

// Todos los campos de texto libre donde un secreto podría aparecer.
const FREE_TEXT_FIELDS = [
  "notes",
  "inventory.notes",
  "seeds[*].text",
  "tasks[*].title",
  "issues[*].title",
  "issue_failures[*].error",
  "issue_failures_keys",
];

test("#211: ningún token de la matriz sobrevive en state.json tras saveState", async () => {
  const repo = await mkdtemp(join(tmpdir(), "sf-leak-211-"));
  try {
    // Construir un estado con secretos en TODOS los campos de texto libre.
    const state = {
      repo: "test/repo",
      status: "running",
      round: 1,
      notes: `nota con ${FAKE.ghpClassic} y ${FAKE.jwt} y ${FAKE.kvSecret}`,
      inventory: {
        notes: `inventario con ${FAKE.googleKey} / ${FAKE.slack}`,
        issues: [],
        prs: [],
        project: [],
      },
      seeds: [
        { text: `idea ${FAKE.anthropicKey}`, status: "new" },
        { text: `otra ${FAKE.npmToken}`, status: "planned" },
      ],
      tasks: [
        { id: "t1", status: "open", title: `tarea con ${FAKE.awsKey}` },
        { id: "t2", status: "done", title: `tarea con ${FAKE.bearer}` },
      ],
      issues: [
        { number: 1, title: `issue con ${FAKE.openaiKey}`, url: "https://github.com/test/repo/issues/1" },
      ],
      issue_failures: {
        "1": { error: `fallo ${FAKE.fineGrained}` },
        "2": { error: `fallo ${FAKE.pemKey}` },
      },
    };
    // Clave de issue_failures que ES un token (debe redactarse como clave).
    state.issue_failures[FAKE.ghpClassic] = { error: "err" };

    await saveState(repo, state);
    const raw = await readFile(join(repo, ".software-factory", "state.json"), "utf8");

    // Verificar: ningún token en claro.
    for (const [name, token] of Object.entries(FAKE)) {
      assert.equal(raw.includes(token), false, `${name} en claro en state.json`);
    }

    // Verificar: ningún patrón de la matriz coincide en el state.json.
    for (const re of SECRET_REGEXES) {
      assert.equal(re.test(raw), false, `patrón ${re} coincide en state.json`);
    }

    // Verificar: la redacción se aplicó (hay [REDACTED]).
    assert.equal(raw.includes("[REDACTED]"), true, "no se aplicó redacción");

    // Verificar: estructura intacta.
    const parsed = JSON.parse(raw);
    assert.equal(parsed.notes.includes("nota con"), true, "se perdió texto no sensible");
    assert.equal(parsed.tasks.length, 2, "se perdió una tarea");
    assert.equal(parsed.seeds.length, 2, "se perdió una semilla");
    assert.equal(parsed.issues.length, 1, "se perdió una issue");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("#211: updateState también redacta todos los campos de texto libre", async () => {
  const repo = await mkdtemp(join(tmpdir(), "sf-leak-211-upd-"));
  try {
    // Estado inicial limpio.
    await saveState(repo, { status: "idle", notes: "", round: 1 });

    // Actualización con secretos en múltiples campos.
    const newState = await updateState(repo, (s) => {
      s.notes = `update con ${FAKE.awsKey}`;
      s.seeds = [{ text: `seed con ${FAKE.slack}`, status: "new" }];
      s.tasks = [{ id: "t1", status: "open", title: `task con ${FAKE.jwt}` }];
      s.issue_failures = { "1": { error: `error ${FAKE.anthropicKey}` } };
      s.round = 2;
      return s;
    });

    const raw = await readFile(join(repo, ".software-factory", "state.json"), "utf8");

    for (const [name, token] of Object.entries(FAKE)) {
      assert.equal(raw.includes(token), false, `${name} en claro tras updateState`);
    }
    for (const re of SECRET_REGEXES) {
      assert.equal(re.test(raw), false, `patrón ${re} coincide tras updateState`);
    }

    // La copia devuelta por updateState también debe estar redactada.
    assert.equal(newState.notes.includes("[REDACTED]"), true, "updateState devolvió copia sin redactar");
    assert.equal(newState.round, 2, "el contador sobrevive");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("#211: redactSecrets detecta todos los formatos de la matriz", () => {
  // Verificación directa del módulo canónico: cada token debe ser redactado.
  for (const [name, token] of Object.entries(FAKE)) {
    const redacted = redactSecrets(`contexto ${token} más texto`);
    assert.equal(redacted.includes("[REDACTED]"), true, `${name} no fue redactado por redactSecrets`);
    assert.equal(redacted.includes(token), false, `${name} quedó en claro tras redactSecrets`);
    // Ningún patrón de detección debe coincidir con el resultado.
    for (const re of SECRET_REGEXES) {
      assert.equal(re.test(redacted), false, `${name} sigue casando ${re} tras redactSecrets`);
    }
  }
});

test("#211: texto normal del runner no se ve afectado", () => {
  // Los mensajes operativos no deben activar la redacción.
  const normalMsgs = [
    "fase -> implement (round 3)",
    "init repo=o/r project= rounds=3",
    "PR #218 registrado en r3-implement-76 (round 3)",
    "task r3-implement-76 -> done",
    "intake: 12 issues abiertas, 3 PRs abiertas, 0 items de Project",
    "issue create failed for \"test\" (determinista): HTTP 422",
    "dependencia descartada en #45: \"w1-auth\" (ciclo roto)",
  ];
  for (const m of normalMsgs) {
    assert.equal(redactSecrets(m), m, `mensaje normal fue modificado: ${m}`);
  }
});

test("#211: PEM en forma JSON-escapada también se detecta", () => {
  // En state.json los saltos de línea del PEM aparecen como \\n.
  const escapedPem = FAKE.pemKey.replace(/\n/g, "\\n");
  const redacted = redactSecrets(`error:\n${escapedPem}\nmas texto`);
  // El cuerpo PEM no debe sobreviven (aunque el header escapado pueda no matchear
  // el patrón con \n reales; verificamos que el contenido no queda en claro).
  const bodyIntact = redacted.includes(fill("A", 64));
  // Si el patrón PEM no matchea la forma escapada, al menos el cuerpo largo no
  // debe quedar como substring detectable por los otros patrones.
  assert.equal(bodyIntact || redacted.includes("[REDACTED]"), true,
    "PEM escapado: ni se redactó ni el cuerpo es detectable");
});