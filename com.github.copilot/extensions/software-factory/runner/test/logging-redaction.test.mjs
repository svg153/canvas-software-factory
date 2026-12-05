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
  bearer: `Bearer ${fill("k", 30)}.mC0_2ab==`,
  pemKey: "-----BEGIN RSA PRIVATE KEY-----",
};

const SECRET_REGEXES = [
  /\bgh[posru]_[A-Za-z0-9]{36}\b/,
  /\bgithub_pat_[A-Za-z0-9]{22,}_[A-Za-z0-9]{22,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}={0,2}\b/i,
  /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY(?: BLOCK)?-----/,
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

test("logEvent escribe events.log sin patrones de tokens", async () => {
  const repo = await mkdtemp(join(tmpdir(), "sf-logredact-"));
  try {
    const lines = [
      "fase -> plan (round 1)",
      `idea seed seed1 (round 1): usa ${FAKE.ghpClassic} y ${FAKE.slack}`,
      `sf-run r1-implement-11 failed: adapter error: ${FAKE.bearer}`,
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