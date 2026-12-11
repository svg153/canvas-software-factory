import { test, expect } from '@playwright/test';
import { execSync, spawn, type ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFileSync, mkdirSync, rmSync } from 'node:fs';

// #340: specs e2e de las vistas del canvas alimentadas con un state.json fixture
// (sin GitHub real ni credenciales). Cubren: navegación entre vistas, render del
// tablero kanban derivado del estado, grafo DAG por olas + inspector de nodo y
// tren de merge (olas y merge). Los screenshots existentes (01–07) quedan intactos
// como baseline; estos empiezan en 08.

const ROOT = process.cwd();
const SERVER_MJS = join(
  ROOT, 'com.github.copilot', 'extensions', 'software-factory', 'runner', 'server.mjs',
);
const SHOT_DIR = join(ROOT, 'artifacts', 'e2e');

let repoDir = '';
let serverUrl = '';
let serverProc: ChildProcess | null = null;
let token = '';

// Repo git temporal con remote origin fake, igual que factory.spec.ts.
function createTempRepo(): string {
  const dir = join(tmpdir(), `sf-views-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'README.md'), '# e2e views\n');
  execSync('git init -b main', { cwd: dir, stdio: 'ignore' });
  execSync('git config user.email "e2e@localhost"', { cwd: dir, stdio: 'ignore' });
  execSync('git config user.name "E2E"', { cwd: dir, stdio: 'ignore' });
  execSync('git add README.md', { cwd: dir, stdio: 'ignore' });
  execSync('git commit -m "init"', { cwd: dir, stdio: 'ignore' });
  execSync('git remote add origin https://github.com/fake/e2e-repo.git', {
    cwd: dir, stdio: 'ignore',
  });
  return dir;
}

// Fixture determinista (issue #340): 3 issues en 3 olas encadenadas.
// Derivación esperada (graph.mjs issueColumn/deriveBoard):
//   #101 (wave 1, sin deps, task implement done)  → In Review
//   #102 (wave 2, dep #101 satisfecha, sin task)  → Ready
//   #103 (wave 3, dep #102 no satisfecha)         → Backlog
// mergeOrder: olas asc → #101, #102, #103. graphLayout: 3 nodos, 2 aristas.
function writeFixtureState(repo: string): void {
  const dir = join(repo, '.software-factory');
  mkdirSync(dir, { recursive: true });
  const state = {
    repo: 'fake/e2e-repo',
    repo_path: repo,
    project_id: null,
    project_owner: null,
    harness: null,
    model: null,
    status: 'running',
    round: 2,
    max_rounds: 3,
    phase: 'implement',
    tasks: [
      {
        id: 'r2-implement-101',
        round: 2,
        phase: 'implement',
        title: 'Implementar #101 (fixture)',
        status: 'done',
        issue: { number: 101, title: 'Fixture: issue base' },
      },
    ],
    issues: [
      {
        title: 'Fixture: issue base',
        url: 'https://github.com/fake/e2e-repo/issues/101',
        number: 101,
        wave: 1,
        depends_on: [],
      },
      {
        title: 'Fixture: issue intermedio',
        url: 'https://github.com/fake/e2e-repo/issues/102',
        number: 102,
        wave: 2,
        depends_on: [101],
      },
      {
        title: 'Fixture: issue hoja',
        url: 'https://github.com/fake/e2e-repo/issues/103',
        number: 103,
        wave: 3,
        depends_on: [102],
      },
    ],
    prs: [],
    seeds: [],
    inventory: null,
    updated_at: new Date().toISOString(),
  };
  writeFileSync(join(dir, 'state.json'), JSON.stringify(state, null, 2));
}

async function startServer(repo: string): Promise<string> {
  const proc = spawn(
    process.execPath,
    [SERVER_MJS, '--repo', repo, '--port', '0'],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  serverProc = proc;

  return await new Promise<string>((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(
      () => reject(new Error(`El servidor standalone no arrancó en 20s. stdout: ${buf}`)),
      20_000,
    );
    proc.stdout?.on('data', (chunk: Buffer) => {
      buf += chunk.toString();
      const m = /Software Factory panel:\s*(http:\/\/\S+?)\/?\s/.exec(buf);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    proc.stderr?.on('data', (chunk: Buffer) => process.stderr.write(chunk));
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`El servidor terminó con código ${code}. stdout: ${buf}`));
    });
  });
}

test.beforeAll(async () => {
  mkdirSync(SHOT_DIR, { recursive: true });
  repoDir = createTempRepo();
  writeFixtureState(repoDir);
  serverUrl = await startServer(repoDir);
  const resp = await fetch(`${serverUrl}/token`);
  token = ((await resp.json()) as { token: string }).token;
});

test.afterAll(async () => {
  serverProc?.kill();
  serverProc = null;
  if (repoDir) rmSync(repoDir, { recursive: true, force: true });
});

test('navegación entre vistas principales y dock (pipeline → Estados → Grafo → Olas)', async ({ page }) => {
  await page.goto(serverUrl);
  // Con state fixture presente el canvas arranca sin tarjeta de init.
  await expect(page.locator('#tabbtn-pipeline')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('#tabbtn-pipeline')).toHaveAttribute('aria-selected', 'true');

  // Pestaña principal Ideas.
  await page.locator('button[data-tab="ideas"]').click();
  await expect(page.locator('#tabbtn-ideas')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#tab-ideas')).toBeVisible();
  await expect(page.locator('#tab-pipeline')).toBeHidden();

  // De vuelta a Pipeline.
  await page.locator('button[data-tab="pipeline"]').click();
  await expect(page.locator('#tabbtn-pipeline')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#tab-pipeline')).toBeVisible();

  // Dock: cada pestaña conmuta su panel y marca aria-selected (selectTab abre el dock).
  for (const tab of ['board', 'graph', 'order'] as const) {
    await page.locator(`.docktab[data-tab="${tab}"]`).click();
    await expect(page.locator(`#tabbtn-${tab}`)).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator(`#tab-${tab}`)).toBeVisible();
  }
  // El dock quedó abierto tras la última pestaña del dock.
  await expect(page.locator('#dockToggle')).toHaveAttribute('aria-expanded', 'true');
});

test('tablero kanban renderiza las columnas derivadas del fixture (#340)', async ({ page }) => {
  await page.goto(serverUrl);
  await page.locator('.docktab[data-tab="board"]').click();
  await expect(page.locator('#tab-board')).toBeVisible({ timeout: 20_000 });

  // Cinco columnas canónicas del tablero (BOARD_COLUMNS en graph.mjs).
  const cols = page.locator('#board .col');
  await expect(cols).toHaveCount(5);
  await expect(cols.nth(0)).toContainText('Backlog');
  await expect(cols.nth(1)).toContainText('Ready');
  await expect(cols.nth(2)).toContainText('In Progress');
  await expect(cols.nth(3)).toContainText('In Review');
  await expect(cols.nth(4)).toContainText('Done');

  // Derivación fixture: #103 backlog, #102 ready, #101 in_review; chips de ola y deps.
  await expect(page.locator('.col-backlog .card', { hasText: '#103' })).toBeVisible();
  await expect(page.locator('.col-ready .card', { hasText: '#102' })).toBeVisible();
  await expect(page.locator('.col-in_review .card', { hasText: '#101' })).toBeVisible();
  // Distribución exacta del fixture: 1 tarjeta por columna ocupada, 0 en las vacías.
  await expect(page.locator('.col-backlog .card')).toHaveCount(1);
  await expect(page.locator('.col-ready .card')).toHaveCount(1);
  await expect(page.locator('.col-in_progress .card')).toHaveCount(0);
  await expect(page.locator('.col-in_review .card')).toHaveCount(1);
  await expect(page.locator('.col-done .card')).toHaveCount(0);
  await expect(page.locator('.col-ready .card .chip', { hasText: 'W2' })).toBeVisible();
  await expect(page.locator('.col-ready .card .chip', { hasText: '←#101' })).toBeVisible();

  await page.screenshot({ path: join(SHOT_DIR, '08-kanban-fixture.png'), fullPage: true });
});

test('grafo DAG por olas: nodos, aristas e inspector al hacer clic (#340)', async ({ page }) => {
  await page.goto(serverUrl);
  await page.locator('.docktab[data-tab="graph"]').click();
  await expect(page.locator('#tab-graph')).toBeVisible({ timeout: 20_000 });

  // Layout del fixture: 3 nodos (una ola cada uno) y 2 aristas encadenadas.
  await expect(page.locator('#graph svg.dag')).toBeVisible();
  await expect(page.locator('#graph g.dagNode')).toHaveCount(3);
  await expect(page.locator('#graph svg.dag path.dagEdge')).toHaveCount(2);
  await expect(page.locator('#graphStats')).toContainText('3 nodos');
  await expect(page.locator('#graphStats')).toContainText('2 aristas');

  // Smoke de interacción: clic en el nodo #102 → inspector con blockers y desbloqueos.
  const inspector = page.locator('#nodeInspector');
  await expect(inspector).toBeHidden();
  await page.locator('g.dagNode[aria-label*="Issue #102"]').click();
  await expect(inspector).toBeVisible();
  await expect(inspector).toContainText('Depende de (blockers)');
  await expect(inspector.locator('.chip', { hasText: '#101' })).toBeVisible();
  await expect(inspector).toContainText('Desbloquea a');
  await expect(inspector.locator('.chip', { hasText: '#103' })).toBeVisible();

  await page.screenshot({ path: join(SHOT_DIR, '09-graph-fixture.png'), fullPage: true });
});

test('tren de merge ordena por olas ascendentes y número (#340)', async ({ page }) => {
  await page.goto(serverUrl);
  await page.locator('.docktab[data-tab="order"]').click();
  await expect(page.locator('#tab-order')).toBeVisible({ timeout: 20_000 });

  // Swimlanes: una ola por issue en el fixture.
  const lanes = page.locator('#waves .wave-lane');
  await expect(lanes).toHaveCount(3);
  await expect(lanes.nth(0)).toContainText('Wave 1');

  // Tren de merge: 3 pasos en orden #101 → #102 → #103 (olas asc).
  const steps = page.locator('#order .train-step');
  await expect(steps).toHaveCount(3);
  const nums = await steps.locator('.step-link').allTextContents();
  expect(nums.map((t) => t.split(' ')[0])).toEqual(['#101', '#102', '#103']);
  await expect(steps.nth(1)).toContainText('Ola 2 · bloqueado por #101');
  await expect(steps.nth(0)).toContainText('raíz de ola');

  await page.screenshot({ path: join(SHOT_DIR, '10-merge-order-fixture.png'), fullPage: true });
});