// #211 — Test de fuga de credenciales: asserts de que ningún secreto acaba
// en las salidas a disco que controla el runner.
//
// Salidas a disco redactadas por el runner (embudo forzado):
//   - state.json  → writeStateUnlocked/redactStateSecrets (#209)
//   - events.log  → logEvent (#119)
//   - pending/*.md (work orders) → writeWorkOrder (#220)
// NO las cubre el runner porque las escribe directamente el proceso del agente
// (subproceso del harness) con writeFile: results/*.md, plan.md, issues-draft.json.
// Esa superficie queda fuera del embudo y se documenta como límite en docs/logging.md.
//
// Recorre TODOS los campos de texto libre de state.json (notes, inventory.notes,
// seeds[*].text, tasks[*].title, issues[*].title, issue_failures[*].error y las
// claves de issue_failures) con los tokens sintéticos de la matriz del módulo
// canónico de redacción (state.mjs → SECRET_PATTERNS). Debe fallar ante
// cualquier coincidencia en claro tras saveState/updateState.
//
// Cobertura por patrón: cada SECRET_PATTERN de state.mjs es ejercitado por al
// menos un FAKES (ver comentarios en FAKE). Dos matices deliberados:
//  - El sk-ant de Anthropic NO puede tener un token exclusivo: cualquier cadena
//    que casa sk-ant-[A-Za-z0-9_-]{20,} casa también el sk- genérico (mismo
//    charset, longitud mayor). Por eso anthropicKey cubre ambos a la vez; la
//    premisa "casa SOLO con ese patrón" aplica al resto de la matriz.
//  - El kv con prefijo de #190 conserva la clave ($1$2[REDACTED]), así que su
//    salida (clave=[REDACTED]) volvería a casar su propio patrón: NO se incluye
//    en SECRET_REGEXES (que exige "no casar" sobre la salida redactada); su
//    cobertura se verifica con raw.includes + el test dedicado.
// Ramas de #190 cubiertas por tokens específicos: valor entrecomillado en comilla
// simple (kvSingleQuoted), sufijo tras la clave [A-Za-z0-9_-]* (kvSuffixedKey) y
// PEM sin END (pemTruncated, rama $ del patrón PEM).
//
// Tokens sintéticos (no reales), construidos por patrón para no emitir
// secretos con forma de credenciales verdaderas.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { saveState, updateState, redactSecrets, writeWorkOrder } from "../lib/state.mjs";

const fill = (c, n) => c.repeat(n);

// Matriz de tokens: un FAKES por formato de SECRET_PATTERNS de state.mjs.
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
  // Bloque base64 >=64 chars con + y = (padding): casa SOLO el patrón base64
  // (#190/#210), ningún otro. El charset [A-Za-z0-9+/] y el lookahead [+=] lo
  // exigen; sin + o = el blob largo no se detecta (límite documentado #210).
  base64Blob: `${fill("W", 60)}+abc==`,
  // kv con prefijo (#190): valor corto ENTRECOMILLADO. #190 admite valores
  // entrecomillados de cualquier longitud; el kv genérico exige \S{12,}, así que
  // este token casa SOLO #190 (rama quoted).
  kvQuoted: `client_secret: "tiny11"`,
  // kv genérico (#210): valor >=12 chars que empieza con un char excluido por
  // #190 (comilla sin cerrar). #190 no matchea (requiere quote balanceada o
  // [^\s"',;]{6,}), pero el kv genérico (\S{12,}) sí: casa SOLO el kv genérico.
  kvGenericOnly: `auth_token:"${fill("v", 14)}`,
  // kv con prefijo (#190) y kv genérico (#210) sobre clave desnuda + valor largo
  // sin comillas: ambos lo catchan (prelimina la guarda del genérico).
  kvSecret: `password=${fill("z", 20)}`,
  kvApiKey: `api_key=${fill("u", 24)}`,
  // #190 rama comilla simple: valor corto entrecomillado con ' que solo casa el
  // kv de prefijo (el genérico exige \S{12,}); sin la rama '[^'\n]*' se filtraría.
  kvSingleQuoted: `client_secret: '${fill("w", 8)}'`,
  // #190 sufijo de clave [A-Za-z0-9_-]*: la clave api_key_v2= solo casa el kv de
  // prefijo gracias al sufijo; ni el genérico (api[_-]?key seguido de [=:]) lo pilla.
  kvSuffixedKey: `api_key_v2=${fill("x", 24)}`,
  // PEM truncado: BEGIN + cuerpo SIN END, la forma real de un stderr recortado en
  // issue_failures[*].error. Ejercita la rama $ del patrón PEM (redacta hasta el
  // final); con END completo esa rama queda sin probar.
  pemTruncated: `-----BEGIN OPENSSH PRIVATE KEY-----\n${fill("C", 64)}`,
};

// Matriz de detección: espejo de los SECRET_PATTERNS de state.mjs que NO preservan
// la clave (todos menos el kv de prefijo #190). Cada regex debe dejar de casar en
// la salida redactada. Omisión deliberada del kv #190: su reemplazo conserva la
// clave (clave=[REDACTED]) y volvería a casar su propio patrón.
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
  // base64 (#190/#210): blob >=64 con + o =, bordes no base64.
  /(?<![A-Za-z0-9+/])(?=[A-Za-z0-9+/]*[+=])[A-Za-z0-9+/]{64,}={0,2}(?![A-Za-z0-9+/=])/,
  // kv genérico (#210): espejo exacto del patrón de state.mjs, incluida la guarda
  // (?!\[REDACTED\]) para no falso-positivar sobre el valor ya redactado.
  /(?<![A-Za-z0-9])(api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|passwd|pwd)\s*[=:]\s*(?!\[REDACTED\])\S{12,}/i,
];

test("#211: ningún token de la matriz sobrevive en state.json tras saveState", async () => {
  const repo = await mkdtemp(join(tmpdir(), "sf-leak-211-"));
  try {
    // Construir un estado con secretos en TODOS los campos de texto libre.
    const state = {
      repo: "test/repo",
      status: "running",
      round: 1,
      notes: `nota con ${FAKE.ghpClassic} y ${FAKE.jwt} y ${FAKE.kvSecret} y ${FAKE.base64Blob} y ${FAKE.kvGenericOnly}`,
      inventory: {
        notes: `inventario con ${FAKE.googleKey} / ${FAKE.slack} y ${FAKE.kvQuoted}`,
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
        { id: "t2", status: "done", title: `task con ${FAKE.bearer}` },
      ],
      issues: [
        {
          number: 1,
          title: `issue con ${FAKE.openaiKey}`,
          url: "https://github.com/test/repo/issues/1",
        },
      ],
      issue_failures: {
        1: { error: `fallo ${FAKE.fineGrained}` },
        2: { error: `fallo ${FAKE.pemKey}` },
      },
    };
    // Clave de issue_failures que ES un token (debe redactarse como clave).
    state.issue_failures[FAKE.ghpClassic] = { error: "err" };

    await saveState(repo, state);
    const raw = await readFile(join(repo, ".software-factory", "state.json"), "utf8");

    // Verificar: ningún token en claro (en su forma cruda Y en su forma
    // JSON-escapada para los que llevan saltos de línea, p. ej. el PEM).
    for (const [name, token] of Object.entries(FAKE)) {
      // state.json se escribe con JSON.stringify, así que un token con " o \
      // aparece escapado (\" \\). Derivamos la forma escapada de forma genérica
      // (no solo \n) para que raw.includes observe la fuga real en disco.
      const forms = [...new Set([token, JSON.stringify(token).slice(1, -1)])];
      for (const form of forms) {
        assert.equal(raw.includes(form), false, `${name} en claro en state.json`);
      }
    }

    // Verificar: ningún patrón de detección casa en el state.json redactado.
    for (const re of SECRET_REGEXES) {
      assert.equal(re.test(raw), false, `patrón ${re} coincide en state.json`);
    }

    // Verificar: la redacción se aplicó (hay [REDACTED]).
    assert.equal(raw.includes("[REDACTED]"), true, "no se aplicó redacción");

    // Verificar: estructura intacta (no se perdió texto no sensible).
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
      s.issue_failures = { 1: { error: `error ${FAKE.anthropicKey}` } };
      s.round = 2;
      return s;
    });

    const raw = await readFile(join(repo, ".software-factory", "state.json"), "utf8");

    for (const [name, token] of Object.entries(FAKE)) {
      const forms = [...new Set([token, JSON.stringify(token).slice(1, -1)])];
      for (const form of forms) {
        assert.equal(raw.includes(form), false, `${name} en claro en state.json`);
      }
    }
    for (const re of SECRET_REGEXES) {
      assert.equal(re.test(raw), false, `patrón ${re} coincide tras updateState`);
    }

    // La copia devuelta por updateState también debe estar redactada.
    assert.equal(
      newState.notes.includes("[REDACTED]"),
      true,
      "updateState devolvió copia sin redactar",
    );
    assert.equal(newState.round, 2, "el contador sobrevive");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("#211: redactSecrets detecta todos los formatos de la matriz", () => {
  // Verificación directa del módulo canónico: cada token debe ser redactado.
  for (const [name, token] of Object.entries(FAKE)) {
    const redacted = redactSecrets(`contexto ${token} más texto`);
    assert.equal(
      redacted.includes("[REDACTED]"),
      true,
      `${name} no fue redactado por redactSecrets`,
    );
    assert.equal(redacted.includes(token), false, `${name} quedó en claro tras redactSecrets`);
    // Ningún patrón de detección debe casar con el resultado.
    for (const re of SECRET_REGEXES) {
      assert.equal(re.test(redacted), false, `${name} sigue casando ${re} tras redactSecrets`);
    }
  }
});

test("#211: el kv con prefijo (#190) conserva la clave al redactar", () => {
  // #190 usa un reemplazo $1$2[REDACTED] que preserva clave y separador. Este
  // comportamiento distinctive se ejercita aquí (no se puede poner su regex en la
  // matriz de "no casar" porque casaría su propia salida clave=[REDACTED]).
  const redacted = redactSecrets(`db ${FAKE.kvQuoted} fin`);
  assert.equal(redacted.includes("tiny11"), false, "el valor entrecomillado sobrevive");
  assert.equal(redacted.includes("[REDACTED]"), true, "no se redactó el kv entrecomillado");
  // La clave client_secret debe preservarse (no el valor).
  assert.equal(
    /client_secret:\s*\[REDACTED\]/.test(redacted),
    true,
    `#190 no preservó la clave: ${redacted}`,
  );
});

test("#211: texto normal del runner no se ve afectado", () => {
  // Los mensajes operativos no deben activar la redacción.
  const normalMsgs = [
    "fase -> implement (round 3)",
    "init repo=o/r project= rounds=3",
    "PR #218 registrado en r3-implement-76 (round 3)",
    "task r3-implement-76 -> done",
    "intake: 12 issues abiertas, 3 PRs abiertas, 0 items de Project",
    'issue create failed for "test" (determinista): HTTP 422',
    'dependencia descartada en #45: "w1-auth" (ciclo roto)',
  ];
  for (const m of normalMsgs) {
    assert.equal(redactSecrets(m), m, `mensaje normal fue modificado: ${m}`);
  }
});

test("#211: PEM en forma JSON-escapada también se detecta", () => {
  // En state.json los saltos de línea del PEM aparecen como \n literales (2
  // chars). El patrón PEM usa [\s\S]*? entre BEGIN y END, que atraviesa esos
  // \n literales, así que el bloque completo (cuerpo incluido) debe redactarse.
  const escapedPem = FAKE.pemKey.replace(/\n/g, "\\n");
  const redacted = redactSecrets(`error:\n${escapedPem}\nmas texto`);
  // El cuerpo PEM NO debe sobrevivir en claro, y sí debe haber redacción.
  assert.equal(redacted.includes(fill("A", 64)), false, "PEM escapado: cuerpo en claro");
  assert.equal(redacted.includes("[REDACTED]"), true, "PEM escapado: no se redactó");
});

// ---------------------------------------------------------------------------
// #225 — Matriz de regresión de redactSecrets (31 casos, >= los 22 exigidos).
// Los gaps del hallazgo (#225, complemento de #190) quedaron corregidos en
// SECRET_PATTERNS; cada caso exige redacción, o passthrough deliberado
// documentado (expectRedacted=false). Tokens sintéticos — ningún secreto real.
const MATRIX_225 = [
  // Controles: formatos ya cubiertos antes de #225 (deben seguir redactándose).
  ["ghp clásico", `ghp_${fill("a", 36)}`, true],
  ["JWT eyJ", `eyJ${fill("r", 20)}.${fill("s", 20)}.${fill("t", 20)}`, true],
  ["kv aws_secret_access_key", `aws_secret_access_key=${fill("w", 20)}`, true],
  [
    "bloque PEM",
    `-----BEGIN RSA PRIVATE KEY-----\n${fill("A", 64)}\n-----END RSA PRIVATE KEY-----`,
    true,
  ],
  ["Bearer header", `Bearer ${fill("k", 30)}.mC0_2ab==`, true],
  ["gcp private_key_id (vía #190)", `private_key_id: ${fill("d", 40)}`, true],
  ["kv entre comillas simples", `password='${fill("x", 10)}'`, true],
  ["base64 con + y padding", `${fill("W", 60)}+abc==`, true],
  ["kv SQL Server=;Password=", `Server=db01;Password=${fill("P", 16)};`, true],
  // Gaps #225 — formatos nuevos: ahora exigen redacción.
  ["base64 slash-only (#210 lo dejaba fuera)", `token ${fill("Q", 63)}/${fill("Z", 10)}`, true],
  ["DSN postgres", `postgres://user:s3cretPw@db.example.com:5432/prod`, true],
  ["DSN mysql", `mysql://admin:longpass123@mysql.host:3306/app`, true],
  ["DSN redis (user vacío)", `redis://:tok3nvalue@cache.internal:6379`, true],
  ["DATABASE_URL con DSN", `DATABASE_URL=postgres://deployer:S3cr3tPw@db.prod:5432/app`, true],
  ["Stripe sk_live_", `sk_live_${fill("s", 24)}`, true],
  ["Stripe rk_live_", `rk_live_${fill("r", 24)}`, true],
  ["GitLab glpat-", `glpat-${fill("g", 24)}`, true],
  ["HuggingFace hf_", `hf_${fill("h", 24)}`, true],
  ["PyPI pypi-", `pypi-${fill("p", 24)}`, true],
  ["Slack app xapp-", `xapp-${fill("x", 12)}`, true],
  ["Linear lin_api_", `lin_api_${fill("l", 24)}`, true],
  ["SendGrid SG.", `SG.${fill("b", 20)}.segmenttwo`, true],
  ["Vault hvs.", `hvs.${fill("v", 24)}`, true],
  [
    "Azure SAS sig=",
    `https://acct.blob.core.windows.net/c?sv=2024&sig=${fill("s", 30)}%2Fabc`,
    true,
  ],
  ["Authorization Basic", `Authorization: Basic ${fill("Y", 24)}==`, true],
  ["JSON kv comillas dobles", `{"password": "sup3rs3cretpw"}`, true],
  ["clave pegada apisecret=", `apisecret=SuperSecret123`, true],
  ["clave api_secret=", `api_secret=${fill("a", 14)}`, true],
  // Passthroughs deliberados (documentados en docs/logging.md): NO se redactan.
  ["hash hex 64 (exclusión por diseño)", fill("0123456789abcdef", 4), false],
  ["URL larga sin credenciales", `https://example.com/${fill("p", 80)}`, false],
  ["YAML block scalar (gap justificado)", `apiSecret:|\n  ${fill("y", 30)}`, false],
];

test("#225: matriz de regresión de redactSecrets (31 casos)", () => {
  for (const [name, input, expectRedacted] of MATRIX_225) {
    const out = redactSecrets(input);
    if (expectRedacted) {
      assert.equal(out.includes("[REDACTED]"), true, `${name}: no fue redactado`);
      assert.notEqual(out, input, `${name}: quedó sin modificar`);
    } else {
      assert.equal(out, input, `${name}: passthrough deliberado pero fue modificado: ${out}`);
    }
  }
});

test("#225: el kv JSON con comillas dobles conserva la clave", () => {
  // La fix de #225 (comilla de cierre opcional tras la clave) debe preservar
  // clave y separador como el kv de #190.
  const redacted = redactSecrets(`payload {"password": "sup3rs3cretpw"} end`);
  assert.equal(redacted.includes("sup3rs3cretpw"), false, "el valor JSON sobrevive");
  assert.equal(
    /"password":\s*\[REDACTED\]/.test(redacted),
    true,
    `no se preservó la clave JSON: ${redacted}`,
  );
});

test("#225: el DSN conserva el scheme al redactar credenciales", () => {
  // La credencial user:pass@ se sustituye por [REDACTED] pero el scheme y el
  // host sobreviven (legibilidad del log).
  const redacted = redactSecrets("connect postgres://user:s3cretPw@db:5432/prod fin");
  assert.equal(redacted.includes("postgres://"), true, "el scheme debe sobrevivir");
  assert.equal(redacted.includes("s3cretPw"), false, "la password debe desaparecer");
  assert.equal(
    /postgres:\/\/\[REDACTED\]db:5432/.test(redacted),
    true,
    `formato inesperado: ${redacted}`,
  );
});

test("#225: URLs y paths normales del runner no se ven afectados", () => {
  // Sin credenciales y con puntuación de path: la heurística slash-only de #225
  // no debe dispararse (el borde izquierdo excluye ".", ":" y "/").
  const normal = [
    "https://github.com/svg153/canvas-software-factory/pull/227",
    "com.github.copilot/extensions/software-factory/runner/lib/state.mjs",
    "PR #225 registrado en r4-implement-43",
  ];
  for (const m of normal) {
    assert.equal(redactSecrets(m), m, `URL/path normal fue modificado: ${m}`);
  }
});

// #220 — El work order (pending/*.md) es superficie a disco controlada por el
// runner: writeWorkOrder debe redactar antes de escribir. Tokens sintéticos.
test("#220: writeWorkOrder no persiste un secreto en claro en pending/*.md", async () => {
  const repo = await mkdtemp(join(tmpdir(), "sf-leak-220-"));
  try {
    const promptFile = join(repo, ".software-factory", "pending", "r1-implement-01.md");
    const task = { id: "r1-implement-01", prompt_file: promptFile };
    const prompt = [
      "# Work order r1-implement-01",
      `token ghp: ${FAKE.ghpClassic}`,
      `jwt: ${FAKE.jwt}`,
      `dsn: postgres://user:s3cretPw@db:5432/prod`,
      `kv: ${FAKE.kvSecret}`,
      "El resto del texto no sensible debe conservarse.",
    ].join("\n");
    await writeWorkOrder(task, prompt);
    const raw = await readFile(promptFile, "utf8");

    for (const [name, token] of Object.entries(FAKE)) {
      const forms = token.includes("\n") ? [token, token.replace(/\n/g, "\\n")] : [token];
      for (const form of forms) {
        assert.equal(raw.includes(form), false, `${name} en claro en pending/*.md`);
      }
    }
    for (const re of SECRET_REGEXES) {
      assert.equal(re.test(raw), false, `patrón ${re} coincide en pending/*.md`);
    }
    assert.equal(raw.includes("[REDACTED]"), true, "no se aplicó redacción al work order");
    assert.equal(
      raw.includes("El resto del texto no sensible debe conservarse."),
      true,
      "se perdió texto no sensible del work order",
    );
    assert.equal(raw.includes("# Work order"), true, "se perdió la estructura del work order");
    assert.equal(task.status, "awaiting_agent");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("#220: writeWorkOrder deja intacto un prompt sin secretos", async () => {
  const repo = await mkdtemp(join(tmpdir(), "sf-leak-220-clean-"));
  try {
    const promptFile = join(repo, ".software-factory", "pending", "r1-plan-02.md");
    const task = { id: "r1-plan-02", prompt_file: promptFile };
    const prompt = "fase -> plan (round 1)\nLee docs/logging.md y abre PR #220.";
    await writeWorkOrder(task, prompt);
    const raw = await readFile(promptFile, "utf8");
    assert.equal(raw, prompt, "un prompt inocente no debe modificarse");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
