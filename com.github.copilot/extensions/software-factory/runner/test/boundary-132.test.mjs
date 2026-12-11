// #132: el allowlist es un boundary efectivo (sin fallbacks git-workspace ni formas de
// drive) y las mutaciones HTTP (import_issues/create_project) usan updateState validado
// bajo lock en lugar de saveState ciego sobre la lectura previa.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { createFactoryServer } from "../lib/http.mjs";
import { createRepoAllowlist } from "../lib/allowlist.mjs";
import { createFactoryService } from "../lib/service.mjs";
import { loadState, saveState } from "../lib/state.mjs";
import { routeWithRepo } from "../../ui.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../");
const extensionDir = join(repoRoot, "com.github.copilot", "extensions", "software-factory");
const IS_WIN = process.platform === "win32";

function listen(server) {
  return new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
}
function closeServer(server) {
  return new Promise((resolveClose, reject) => {
    server.close((error) => (error ? reject(error) : resolveClose()));
  });
}
async function actionTokenFrom(server) {
  return (await (await fetch(`http://127.0.0.1:${server.address().port}/token`)).json()).token;
}

// --- (b) formas de drive rechazadas por la allowlist -------------------------

test("#132: authorize/resolve rechazan raíces de unidad y formas de drive (fail-closed)", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "sf-drive-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const workspace = join(base, "ws");
  await mkdir(workspace);
  const allowlist = createRepoAllowlist({ defaultRepo: () => workspace, env: {} });
  const driveForms = IS_WIN
    ? ["C:\\", "C:/", "C:", "D:\\", "\\\\?\\C:\\", "\\\\server\\share"]
    : ["/"];
  for (const form of driveForms) {
    assert.throws(() => allowlist.authorize(form), /sf_repo_no_permitido/, `authorize(${form})`);
    assert.throws(() => allowlist.resolve(form), /sf_repo_no_permitido/, `resolve(${form})`);
  }
  // Un defaultRepo o SF_ALLOWED_ROOTS con forma de drive no abre la unidad.
  const openUnit = createRepoAllowlist({
    defaultRepo: () => (IS_WIN ? "C:\\" : "/"),
    env: { SF_ALLOWED_ROOTS: IS_WIN ? "C:\\" : "/" },
  });
  for (const probe of IS_WIN ? ["C:\\Windows", "C:\\Users"] : ["/usr", "/etc"]) {
    assert.throws(() => openUnit.resolve(probe), /sf_repo_no_permitido/, `resolve(${probe})`);
  }
  // Control: un subdirectorio legítimo del workspace sí pasa.
  const inner = join(workspace, "repo");
  await mkdir(inner);
  assert.equal(allowlist.resolve(inner), allowlist.resolve(join(inner, ".")));
});

// --- (a) peticiones fuera del scope de sesión/instancia rechazadas ------------

test("#132: HTTP rechaza repos fuera del scope y formas de drive sin tocar estado", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "sf-scope-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const workspace = join(base, "ws");
  const externalGit = join(base, "external"); // parece un repo: no debe colar por fallback
  await mkdir(workspace);
  await mkdir(join(externalGit, ".git"), { recursive: true });
  const allowlist = createRepoAllowlist({ defaultRepo: () => workspace, env: {} });
  const touched = [];
  const server = createFactoryServer({
    extensionDir,
    defaultRepo: () => workspace,
    resolveRepo: (requested) => allowlist.resolve(requested),
    readState: async (repo) => {
      touched.push(repo);
      return { repo };
    },
    ensureWatch: (repo) => touched.push(repo),
    applyAction: async (repo) => {
      touched.push(repo);
      return { repo };
    },
    subscribe: (repo) => touched.push(repo),
  });
  await listen(server);
  t.after(() => closeServer(server));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const token = await actionTokenFrom(server);
  const rejected = [externalGit, join(workspace, "..", "other"), "C:\\Users", "C:"];
  for (const repo of rejected) {
    if (!IS_WIN && repo.startsWith("C:")) continue;
    const get = await fetch(`${baseUrl}${routeWithRepo("/state", repo)}`, {
      headers: { "x-sf-token": token },
    });
    const post = await fetch(`${baseUrl}${routeWithRepo("/action", repo)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-sf-token": token },
      body: JSON.stringify({ actionName: "pause", input: {} }),
    });
    assert.equal(get.status, 400, repo);
    assert.deepEqual(await get.json(), { error: "sf_repo_no_permitido" });
    assert.equal(post.status, 400, repo);
    assert.deepEqual(await post.json(), { error: "sf_repo_no_permitido" });
  }
  assert.deepEqual(touched, [], "fuera de scope: el servidor no llega a leer ni mutar estado");
});

test("#132: extension.mjs ya no cae al fallback git-workspace en resolveRepoInput", async () => {
  const src = await readFile(join(extensionDir, "extension.mjs"), "utf8");
  assert.ok(
    !src.includes("realpathSync"),
    "sin realpath: el fallback de rutas arbitrarias desapareció",
  );
  const fn = src.match(/function resolveRepoInput\(requested\) \{[\s\S]*?\n\}/);
  assert.ok(fn, "resolveRepoInput existe");
  assert.match(
    fn[0],
    /return allowlist\.resolve\(requested\);/,
    "la allowlist es el único boundary",
  );
  assert.ok(
    !fn[0].includes("repoIsGitWorkspace"),
    "sin fallback 'es workspace git' en la resolución",
  );
});

// --- (c) import_issues/create_project migrados a updateState ------------------

async function makeRepo(t, state) {
  const repoDir = await mkdtemp(join(tmpdir(), "sf-mut-"));
  t.after(() => rm(repoDir, { recursive: true, force: true }));
  await mkdir(join(repoDir, ".software-factory"));
  await saveState(repoDir, {
    repo_path: repoDir,
    round: 1,
    phase: "plan",
    tasks: [],
    issues: [],
    notes: "",
    ...state,
  });
  return repoDir;
}

test("#132: import_issues fusiona con cambios concurrentes (updateState, no saveState ciego)", async (t) => {
  const repoDir = await makeRepo(t, { repo: "o/r" });
  const runGh = async (args) => {
    if (args[0] === "issue") {
      // Escritura concurrente del runner mientras el HTTP pending resolve su gh.
      const cur = await loadState(repoDir);
      cur.notes = "cambio concurrente del runner";
      await saveState(repoDir, cur);
      return JSON.stringify([
        { number: 7, title: "Siete", url: "https://github.com/o/r/issues/7", labels: [] },
      ]);
    }
    throw new Error(`args inesperadas: ${args.join(" ")}`);
  };
  const service = createFactoryService({ defaultRepo: () => repoDir, runGh, onPlay: () => false });
  const out = await service.applyAction(repoDir, "import_issues");
  assert.equal(out.imported, 1);
  const final = await loadState(repoDir);
  assert.equal(
    final.notes,
    "cambio concurrente del runner",
    "la mutación no pisa lo que cambió en paralelo",
  );
  assert.equal(
    final.issues.find((i) => Number(i.number) === 7)?.url,
    "https://github.com/o/r/issues/7",
  );
});

test("import_issues adopta un Project existente del repo si el run no tiene", async (t) => {
  const repoDir = await makeRepo(t, { repo: "o/r" });
  const runGh = async (args) => {
    if (args[0] === "issue")
      return JSON.stringify([
        {
          number: 7,
          title: "Siete",
          url: "https://github.com/o/r/issues/7",
          labels: [{ name: "epic" }],
          author: { login: "o" },
        },
      ]);
    if (args[0] === "api" && args[1] === "graphql")
      return JSON.stringify({
        data: {
          repository: {
            projectsV2: {
              nodes: [
                {
                  id: "PVT_42",
                  number: 42,
                  title: "Roadmap",
                  url: "https://github.com/users/o/projects/42",
                  owner: { login: "o" },
                },
              ],
            },
          },
        },
      });
    throw new Error(`args inesperadas: ${args.join(" ")}`);
  };
  const service = createFactoryService({ defaultRepo: () => repoDir, runGh, onPlay: () => false });
  const out = await service.applyAction(repoDir, "import_issues");
  assert.equal(out.imported, 1);
  assert.equal(out.epics, 1);
  assert.deepEqual(out.project, { adopted: { number: 42, title: "Roadmap" } });
  const final = await loadState(repoDir);
  assert.equal(final.project_id, "42");
  assert.equal(final.project_pvt_id, "PVT_42");
  assert.equal(final.project_url, "https://github.com/users/o/projects/42");
  assert.equal(final.project_owner, "o");
  assert.equal(final.issues[0].type, "epic");
  assert.deepEqual(final.issues[0].labels, ["epic"]);
});

test("#371: import concurrente: el reporte project.adopted cita el project_id realmente adoptado", async (t) => {
  const repoDir = await makeRepo(t, { repo: "o/r" });
  const projectsNode = {
    id: "PVT_42",
    number: 42,
    title: "Roadmap",
    url: "https://github.com/users/o/projects/42",
    owner: { login: "o" },
  };
  let parallel = false;
  const runGh = async (args) => {
    if (args[0] === "issue") return JSON.stringify([]);
    if (args[0] === "api" && args[1] === "graphql") {
      // Otro proceso import gana la carrera y pone su Project (77) entre el
      // readState de este import y el updateState de adopción.
      if (!parallel) {
        parallel = true;
        const cur = await loadState(repoDir);
        cur.project_id = "77";
        cur.project_pvt_id = "PVT_77";
        cur.project_url = "https://github.com/users/o/projects/77";
        cur.project_owner = "o";
        await saveState(repoDir, cur);
      }
      return JSON.stringify({ data: { repository: { projectsV2: { nodes: [projectsNode] } } } });
    }
    throw new Error(`args inesperadas: ${args.join(" ")}`);
  };
  const service = createFactoryService({ defaultRepo: () => repoDir, runGh, onPlay: () => false });
  const out = await service.applyAction(repoDir, "import_issues");
  assert.ok(out.project?.adopted, "sigue reportando la adopción (merged truthy, estado intacto)");
  assert.equal(
    out.project.adopted.number,
    77,
    "el reporte lee el current final del mutador, no los datos del import actual",
  );
  const final = await loadState(repoDir);
  assert.equal(final.project_id, "77", "la guarda anti-carrera no pisa el adoptado en paralelo");
});

test("import_issues informa Projects múltiples sin adoptar ninguno", async (t) => {
  const repoDir = await makeRepo(t, { repo: "o/r" });
  const runGh = async (args) => {
    if (args[0] === "issue") return JSON.stringify([]);
    if (args[0] === "api" && args[1] === "graphql")
      return JSON.stringify({
        data: {
          repository: {
            projectsV2: {
              nodes: [
                { id: "PVT_1", number: 1, title: "Roadmap", url: "u1", owner: { login: "o" } },
                { id: "PVT_2", number: 2, title: "Tasks", url: "u2", owner: { login: "o" } },
              ],
            },
          },
        },
      });
    throw new Error(`args inesperadas: ${args.join(" ")}`);
  };
  const service = createFactoryService({ defaultRepo: () => repoDir, runGh, onPlay: () => false });
  const out = await service.applyAction(repoDir, "import_issues");
  assert.equal(out.imported, 0);
  assert.equal(out.project.available.length, 2);
  const final = await loadState(repoDir);
  assert.ok(!final.project_id, "no se adopta nada con ambigüedad");
});

test("#132: create_project solo escribe los campos del Project sobre el estado actual", async (t) => {
  const repoDir = await makeRepo(t, {
    repo: "o/r",
    issues: [{ number: 1, title: "Uno", url: "https://github.com/o/r/issues/1" }],
  });
  const runGh = async (args) => {
    if (args[0] === "project" && args[1] === "create") {
      const cur = await loadState(repoDir);
      cur.notes = "actualizado en paralelo";
      await saveState(repoDir, cur);
      return JSON.stringify({
        number: 42,
        id: "PVT_8",
        url: "https://github.com/users/o/projects/42",
      });
    }
    if (args[0] === "project" && args[1] === "link") return "";
    throw new Error(`args inesperadas: ${args.join(" ")}`);
  };
  const service = createFactoryService({ defaultRepo: () => repoDir, runGh, onPlay: () => false });
  const out = await service.applyAction(repoDir, "create_project");
  assert.equal(out.created, true);
  const final = await loadState(repoDir);
  assert.equal(final.project_id, "42");
  assert.equal(final.project_pvt_id, "PVT_8");
  assert.equal(final.project_url, "https://github.com/users/o/projects/42");
  assert.equal(final.project_owner, "o");
  assert.equal(final.notes, "actualizado en paralelo", "los cambios concurrentes sobreviven");
  assert.equal(final.issues.length, 1, "el resto del estado no se pierde");
});

test("#132: mutación rechazada si state.json desaparece (no se resucita a ciegas)", async (t) => {
  const repoDir = await makeRepo(t, { repo: "o/r" });
  const killer = async (args) => {
    if (args[0] === "issue") {
      await rm(join(repoDir, ".software-factory", "state.json"), { force: true });
      return JSON.stringify([
        { number: 9, title: "Nueve", url: "https://github.com/o/r/issues/9", labels: [] },
      ]);
    }
    if (args[0] === "project" && args[1] === "create") {
      await rm(join(repoDir, ".software-factory", "state.json"), { force: true });
      return JSON.stringify({
        number: 43,
        id: "PVT_9",
        url: "https://github.com/users/o/projects/43",
      });
    }
    throw new Error(`args inesperadas: ${args.join(" ")}`);
  };
  const service = createFactoryService({
    defaultRepo: () => repoDir,
    runGh: killer,
    onPlay: () => false,
  });
  await assert.rejects(
    () => service.applyAction(repoDir, "import_issues"),
    (e) => e.code === "sf_no_state",
  );
  await assert.rejects(
    () => service.applyAction(repoDir, "create_project"),
    (e) => e.code === "sf_no_state",
  );
  const { existsSync } = await import("node:fs");
  assert.ok(
    !existsSync(join(repoDir, ".software-factory", "state.json")),
    "el estado eliminado no se recrea",
  );
});
