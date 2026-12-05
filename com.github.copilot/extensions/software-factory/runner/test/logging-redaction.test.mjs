// #119 — events.log no debe contener tokens ni datos sensibles.
// logEvent es el único embudo de escritura de events.log (ver docs/logging.md):
// redacta secretos conocidos antes de appendear. Estos tests verifican la
// redacción y que un events.log real no deja pasar patrones de tokens.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { redactSecrets, logEvent } from "../lib/state.mjs";

// Tokens sintéticos (no reales): se construyen por patrón para no emitir
// secretos con forma de credenciales verdaderas.
const fill = (c, n) => c.repeat(n);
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
  genericKv: `api_key=${fill("u", 24)}`,
  // PEM completo: el secreto está en el CUERPO, no solo en el header.
  pemKey: `-----BEGIN RSA PRIVATE KEY-----\n${fill("A", 64)}\n${fill("B", 64)}\n-----END RSA PRIVATE KEY-----`,
};
const PEM_BODY = `${fill("A", 64)}\n${fill("B", 64)}`;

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
  /(?<![A-Za-z0-9_])Bearer\s+[A-Za-z0-9._~+/-]{16,}={0,2}/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/,
  /\b(api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|passwd|pwd)\s*[=:]\s*\S{12,}/i,
];

test("redactSecrets redacta todas las familias de tokens conocidas", () => {
  for (const [name, token] of Object.entries(FAKE)) {
    const redacted = redactSecrets(`contexto ${token} más texto`);
    assert.equal(redacted.includes("[REDACTED]"), true, `${name} no fue redactado`);
    assert.equal(redacted.includes(token), false, `${name} quedó en claro`);
    for (const re of SECRET_REGEXES) {
      assert.equal(re.test(redacted), false, `${name} sigue casando ${re}`);
    }
  }
});

test("redactSecrets no altera mensajes normales del runner", () => {
  const msgs = [
    "fase -> implement (round 1)",
    "init repo=o/r project= rounds=3",
    "PR #154 registrado en r1-implement-09 (round 1)",
    "task r1-implement-10 -> done",
    "intake: 12 issues abiertas, 3 PRs abiertas, 0 items de Project",
  ];
  for (const m of msgs) assert.equal(redactSecrets(m), m);
});

test("redactSecrets cubre tokens pegados a otros caracteres y clave-valor genérico", () => {
  const cases = [
    // Separador no alfanumérico delante: el lookbehind no bloquea.
    `err token=xyz<${FAKE.ghpClassic}>`,
    // Sufijo tras el token: el cuerpo greedy consume el token completo.
    `${FAKE.fineGrained}_suffix`,
    // Par clave-valor genérico de stderr de CLIs de harness.
    `auth failure: password=${fill("z", 20)}`,
    `error: access_token: ${fill("y", 25)}`,
  ];
  for (const c of cases) {
    const redacted = redactSecrets(c);
    assert.equal(redacted.includes("[REDACTED]"), true, `no se redactó: ${c.slice(0, 40)}`);
    for (const re of SECRET_REGEXES) {
      assert.equal(re.test(redacted), false, `sigue casando ${re}: ${redacted.slice(0, 60)}`);
    }
  }
});

test("redactSecrets elimina el cuerpo de una clave PEM, no solo el header", () => {
  const redacted = redactSecrets(`adapter error:\n${FAKE.pemKey}\nmas texto`);
  assert.equal(redacted.includes(PEM_BODY), false, "el cuerpo de la clave PEM sobrevive en claro");
  assert.equal(redacted.includes("PRIVATE KEY"), false, "el header PEM sobrevive");
  assert.equal(redacted.includes("mas texto"), true, "el texto no sensible se conserva");
  // PEM truncado (sin END): se redacta hasta el final del mensaje.
  const truncated = redactSecrets(`boom\n-----BEGIN EC PRIVATE KEY-----\n${fill("C", 64)}`);
  assert.equal(truncated.includes(fill("C", 64)), false, "cuerpo de PEM truncado en claro");
});

test("logEvent escribe events.log sin patrones de tokens", async () => {
  const repo = await mkdtemp(join(tmpdir(), "sf-logredact-"));
  try {
    const lines = [
      "fase -> plan (round 1)",
      `idea seed seed1 (round 1): usa ${FAKE.ghpClassic} y ${FAKE.slack}`,
      `sf-run r1-implement-11 failed: adapter error: ${FAKE.bearer}`,
      `sf-run r1-implement-12 failed: ${FAKE.pemKey}`,
      `sf-run r1-implement-13 failed: ${FAKE.anthropicKey} / ${FAKE.jwt}`,
    ];
    for (const l of lines) await logEvent(repo, l);
    const log = await readFile(join(repo, ".software-factory", "events.log"), "utf8");
    assert.equal(log.includes("[REDACTED]"), true, "la redacción no se aplicó al log");
    assert.equal(log.includes("fase -> plan (round 1)"), true, "límites normales se pierden");
    for (const re of SECRET_REGEXES) {
      assert.equal(re.test(log), false, `events.log contiene un patrón de token: ${re}`);
    }
    for (const token of Object.values(FAKE)) {
      assert.equal(log.includes(token), false, "token en claro en events.log");
    }
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});