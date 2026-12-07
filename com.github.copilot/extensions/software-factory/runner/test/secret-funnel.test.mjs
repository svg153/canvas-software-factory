// #209 — embudo forzado de redacción: las DOS únicas salidas a disco del
// runner (events.log vía logEvent y state.json vía saveState/updateState)
// no deben dejar pasar secretos en ningún campo. Este test inyecta cada
// familia de token en eventos.log Y en los campos de texto libre de
// state.json (notes, inventory.notes, issue_failures[*].error, seeds[*].text,
// títulos de tasks/issues y las claves de issue_failures) y verifica
// que ninguna aparece en claro en disco.
//
// Tokens sintéticos (no reales), igual que logging-redaction.test.mjs: se
// construyen por patrón para no emitir secretos con forma de credenciales
// verdaderas.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { logEvent, saveState, updateState, redactSecrets } from "../lib/state.mjs";

const fill = (c, n) => c.repeat(n);

// Matriz de 8 formatos exigidos por #209.
const FAKE = {
  github: `ghp_${fill("a", 36)}`,
  google: `AIza${fill("j", 35)}`,
  anthropic: `sk-ant-api03-${fill("p", 40)}`,
  npmToken: `npm_${fill("n", 36)}`,
  jwt: `eyJ${fill("r", 20)}.${fill("s", 20)}.${fill("t", 20)}`,
  slack: `xoxb-${fill("h", 25)}`,
  awsKey: `AKIA${fill("I", 16)}`,
  pemKey: `-----BEGIN RSA PRIVATE KEY-----\n${fill("A", 64)}\n${fill("B", 64)}\n-----END RSA PRIVATE KEY-----`,
};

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
  /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/,
];

test("logEvent no deja pasar ningún formato de la matriz", async () => {
  const repo = await mkdtemp(join(tmpdir(), "sf-funnel-log-"));
  try {
    for (const [name, token] of Object.entries(FAKE)) {
      await logEvent(repo, `test ${name}: ${token}`);
    }
    const log = await readFile(join(repo, ".software-factory", "events.log"), "utf8");
    for (const [name, token] of Object.entries(FAKE)) {
      assert.equal(log.includes(token), false, `${name} en claro en events.log`);
      for (const re of SECRET_REGEXES) {
        assert.equal(re.test(log), false, `${name} sigue casando ${re} en events.log`);
      }
    }
    assert.equal(log.includes("[REDACTED]"), true, "la redacción no se aplicó al log");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("saveState no deja pasar ningún formato en TODOS los campos de texto libre", async () => {
  const repo = await mkdtemp(join(tmpdir(), "sf-funnel-state-"));
  try {
    const state = {
      notes: `nota con ${FAKE.github} y ${FAKE.jwt}`,
      inventory: { notes: `inventario con ${FAKE.google} / ${FAKE.slack}` },
      issue_failures: {
        1: { error: `fallo ${FAKE.anthropic}` },
        2: { error: `fallo ${FAKE.npmToken}` },
        3: { error: `fallo ${FAKE.awsKey}` },
        4: { error: `fallo ${FAKE.pemKey}` },
      },
      // #209/Hallazgo 1: seeds y títulos también deben redactarse.
      seeds: [{ text: `idea ${FAKE.github}` }],
      tasks: [{ id: "t1", status: "open", title: `tarea con ${FAKE.jwt}` }],
    };
    // Inyectar también una entrada cuyo título (clave) ES un token: la clave se
    // redacta para que no quede un token visible como identificador. (El token
    // va desnudo, sin prefijo `_`: el lookbehind de los patrones excluye
    // caracteres de palabra a propósito, para no dar falsos positivos.)
    state.issue_failures[FAKE.slack] = { error: "err" };
    // El PEM en JSON lleva los saltos de línea escapados como `\\n`; usar esa
    // forma para que el test no sea vacuo (con saltos reales nunca aparecería).
    const escapedPem = FAKE.pemKey.replace(/\n/g, "\\n");

    await saveState(repo, state);
    const raw = await readFile(join(repo, ".software-factory", "state.json"), "utf8");
    assert.equal(raw.includes(escapedPem), false, "PEM en claro (forma escapada) en state.json");
    for (const [name, token] of Object.entries(FAKE)) {
      // PEM: el cuerpo es el secreto, no solo el header.
      assert.equal(raw.includes(token), false, `${name} en claro en state.json`);
      for (const re of SECRET_REGEXES) {
        assert.equal(re.test(raw), false, `${name} sigue casando ${re} en state.json`);
      }
    }
    assert.equal(raw.includes("[REDACTED]"), true, "la redacción no se aplicó a state.json");
    // Los campos no sensibles y la estructura sobreviven intactos.
    assert.equal(raw.includes("nota con"), true, "se perdió el texto no sensible de notes");
    assert.equal(
      raw.includes('"issue_failures"'),
      true,
      "se perdió la estructura de issue_failures",
    );
    assert.equal(raw.includes('"tasks"'), true, "se perdieron las tareas");
    assert.equal(raw.includes('"seeds"'), true, "se perdieron las semillas");
    const parsed = JSON.parse(raw);
    assert.equal(
      Object.keys(parsed.issue_failures).length,
      5,
      "se perdió una entrada de issue_failures",
    );
    assert.equal(parsed.tasks.length, 1, "se perdió la tarea");
    // El token de GitHub no aparece en la clave de issue_failures.
    const keys = Object.keys(parsed.issue_failures);
    for (const k of keys)
      assert.equal(k.includes(FAKE.slack), false, `clave de issue_failures con token: ${k}`);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("saveState no muta el estado en memoria (redacta una copia)", async () => {
  const repo = await mkdtemp(join(tmpdir(), "sf-funnel-muta-"));
  try {
    const state = { notes: `token ${FAKE.slack}` };
    await saveState(repo, state);
    // El caller conserva su objeto original; solo la copia a disco se redacta.
    assert.equal(state.notes, `token ${FAKE.slack}`, "saveState mutó el estado en memoria");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("updateState redacta secretos igual que saveState", async () => {
  const repo = await mkdtemp(join(tmpdir(), "sf-funnel-update-"));
  try {
    // Crear un estado inicial.
    await saveState(repo, { status: "idle", notes: "" });
    // Actualizar con notas secretas.
    const newState = await updateState(repo, (s) => {
      s.notes = `actualización con ${FAKE.awsKey}`;
      s.round = (s.round || 0) + 1;
      return s;
    });
    const raw = await readFile(join(repo, ".software-factory", "state.json"), "utf8");
    assert.equal(raw.includes(FAKE.awsKey), false, "AKIA en claro en state.json tras updateState");
    for (const re of SECRET_REGEXES) {
      assert.equal(re.test(raw), false, `AKIA sigue casando ${re} en state.json tras updateState`);
    }
    // updateState devuelve la copia redactada (la misma que se escribe a disco
    // y se broadcastea por SSE): no puede contener el token en claro.
    assert.equal(
      newState.notes,
      "actualización con [REDACTED]",
      "updateState devolvió la copia sin redactar",
    );
    assert.equal(newState.round, 1, "el contador sobrevive intacto");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
test("kv pattern no false-positive en valores como bypass= y compass:", async () => {
  const repo = await mkdtemp(join(tmpdir(), "sf-funnel-fp-"));
  try {
    // Casos de falso positivo que NO deben redactarse.
    const falsePositives = [
      "bypass=whatever1",
      "compass: xyz123",
      "enabled=false",
      "verbose=true",
      "debug_mode=off",
    ];

    for (const text of falsePositives) {
      await logEvent(repo, text);
    }

    const log = await readFile(join(repo, ".software-factory", "events.log"), "utf8");

    // Verificar que ninguno se redactó (deben aparecer en claro).
    for (const text of falsePositives) {
      assert.equal(log.includes(text), true, `falso positivo redactado: ${text}`);
    }

    // Verificar que NO hay [REDACTED] para estos casos.
    assert.equal(log.includes("[REDACTED]"), false, "se redactó un falso positivo");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("base64 pattern no false-positive en URLs largas sin + o =", async () => {
  const repo = await mkdtemp(join(tmpdir(), "sf-funnel-b64-fp-"));
  try {
    // URL larga sin caracteres + o = que NO debe activar la heurística base64.
    const longUrl = "https://example.com/api/v1/resources/" + "x".repeat(60);
    const longHash = "a".repeat(64);

    await logEvent(repo, longUrl);
    await logEvent(repo, longHash);

    const log = await readFile(join(repo, ".software-factory", "events.log"), "utf8");

    // Ambos deben aparecer en claro (no se activó la heurística base64).
    assert.equal(log.includes(longUrl), true, "URL larga fue redactada falsamente");
    assert.equal(log.includes(longHash), true, "hash largo fue redactado falsamente");
    assert.equal(log.includes("[REDACTED]"), false, "heurística base64 activó un falso positivo");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

// #210: la issue pide explícitamente fijar el comportamiento del "token
// alfanumérico corto" (límite documentado de la heurística base64: <64 chars
// o sin +/= no se detecta). Verifica que un token corto puramente alfanumérico
// no se redacta (no es kv porque no va en forma clave=valor).
test("token alfanumérico corto sin separador no se redacta (límite base64 #210)", () => {
  const cases = [
    "AbCdEf1234567890", // 16 chars alfanumérico, sin +/=, sin clave
    fill("x", 20), // 20 chars, <64
  ];
  for (const c of cases) {
    assert.equal(redactSecrets(c), c, `token corto redactado falsamente: ${c}`);
  }
});

// #210→#225: la heurística base64 original exigía + o = (no /), pero #225
// añadió un patrón complementario que SÍ redacta blobs >=64 con / como único
// char distintivo (sin + ni =). El límite #210 queda sustituido por #225.
test("blob >=64 con / como único char distintivo SÍ se redacta (#225)", () => {
  const onlySlash = "Q".repeat(40) + "/" + "R".repeat(30); // 71 chars, solo /
  assert.equal(onlySlash.length >= 64, true, "sanity: cadena < 64");
  assert.equal(
    redactSecrets(onlySlash).includes("[REDACTED]"),
    true,
    "blob solo-/ no se redactó (patrón #225 no aplicado)",
  );
  // Un blob base64 real con padding = sí se redacta (cobertura positiva).
  const withPad = "Q".repeat(64) + "=="; // 64 chars de cuerpo + padding =
  assert.equal(redactSecrets(withPad).includes("[REDACTED]"), true, "blob con = no se redactó");
});

// #210: cobertura positiva — los ajustes de kv/base64 NO deben dejar de detectar
// secretos reales. Fija la afirmación del CHANGELOG "secretos reales siguen
// redactados" dentro del mismo archivo de regresión.
test("secretos reales kv siguen redactados tras el anclaje (#210)", () => {
  const real = [
    "password=secret123",
    "api_key=abc123def456",
    "db_secret=hunter2xyz", // término tras _ (lookbehind lo permite)
    "x_password=abcdef123",
    "access_token=ghp_abc123def456",
  ];
  for (const c of real) {
    assert.equal(redactSecrets(c).includes("[REDACTED]"), true, `secreto real NO redactado: ${c}`);
  }
});
