import { test, expect } from '@playwright/test';
import { execSync, spawn, type ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFileSync, mkdirSync, rmSync } from 'node:fs';

// #122: el canvas debe poder arrancar la fábrica SIN pasar el repo explícitamente
// (ni ?repo= en la URL ni --repo al servidor): el repo se auto-detecta del cwd de
// la sesión (server.mjs: parseServerArgs defaults repo = process.cwd()) y el
// owner/repo se deriva del remote origin con la acción autofill.

const ROOT = process.cwd();
const SERVER_MJS = join(
  ROOT, 'com.github.copilot', 'extensions', 'software-factory', 'runner', 'server.mjs',
);
const SHOT_DIR = join(ROOT, 'artifacts', 'e2e');

let repoDir = '';
let serverUrl = '';
let serverProc: ChildProcess | null = null;
let token = '';

// Repo git temporal con remote origin fake (deriveGithubRepo lo detecta offline).
function createTempRepo(): string {
  const dir = join(tmpdir(), `sf-autodetect-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'README.md'), '# auto-detect e2e\n');
  execSync('git init -b main', { cwd: dir, stdio: 'ignore' });
  execSync('git config user.email "e2e@localhost"', { cwd: dir, stdio: 'ignore' });
  execSync('git config user.name "E2E"', { cwd: dir, stdio: 'ignore' });
  execSync('git add README.md', { cwd: dir, stdio: 'ignore' });
  execSync('git commit -m "init"', { cwd: dir, stdio: 'ignore' });
  execSync('git remote add origin https://github.com/fake/e2e-repo.git', {
    cwd: dir,
    stdio: 'ignore',
  });
  return dir;
}

// Arranca el servidor standalone SIN --repo: el repo por defecto es el cwd
// (process.cwd() = repoDir), que es exactamente el escenario "sin repo explícito".
async function startServerWithoutRepo(repo: string): Promise<string> {
  const proc = spawn(
    process.execPath,
    [SERVER_MJS, '--port', '0'],
    { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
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

async function getState(page: import('@playwright/test').Page): Promise<Record<string, unknown>> {
  const resp = await page.request.get(`${serverUrl}/state`, { headers: { 'x-sf-token': token } });
  return (await resp.json()) as Record<string, unknown>;
}

test.beforeAll(async () => {
  mkdirSync(SHOT_DIR, { recursive: true });
  repoDir = createTempRepo();
  serverUrl = await startServerWithoutRepo(repoDir);
  const resp = await fetch(`${serverUrl}/token`);
  token = ((await resp.json()) as { token: string }).token;
});

test.afterAll(async () => {
  // Espera la salida del servidor (y de sus hijos) antes de borrar el repo temporal;
  // rmSync con force sobrevive a ficheros ya liberados por procesos hijos.
  const proc = serverProc;
  serverProc = null;
  if (proc && proc.exitCode === null) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 3_000);
      proc.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  }
  proc?.kill();
  if (repoDir) {
    try { rmSync(repoDir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best effort */ }
    repoDir = '';
  }
});

test('el canvas abre sin parámetro repo y muestra el repo auto-detectado', async ({ page }) => {
  await page.goto(serverUrl); // URL sin ?repo=

  await expect(page.locator('#initBtn')).toBeVisible();
  // La URL de navegación no lleva parámetro repo.
  expect(new URL(page.url()).searchParams.get('repo')).toBeNull();

  // El panel muestra la ruta del repo por defecto del servidor (cwd = repo temporal).
  await expect
    .poll(async () => page.locator('#repopath').textContent(), { timeout: 20_000 })
    .toContain('sf-autodetect-');
  await page.screenshot({ path: join(SHOT_DIR, '04-autodetect-canvas-sin-repo.png'), fullPage: true });
});

test('auto-detección del owner/repo desde el remote origin (autofill)', async ({ page }) => {
  await page.goto(serverUrl);
  await page.locator('#detectBtn').click();
  await expect(page.locator('#ghrepo')).toHaveValue('fake/e2e-repo', { timeout: 20_000 });
  await page.screenshot({ path: join(SHOT_DIR, '05-autodetect-owner-repo.png') });
});

test('el botón «Iniciar fábrica» funciona sin repo explícito', async ({ page }) => {
  await page.goto(serverUrl);
  await page.locator('#initBtn').click();
  await expect
    .poll(async () => (await getState(page)).status as string, { timeout: 30_000 })
    .not.toBe('missing');
  // Tras init, el panel sigue mostrando la carpeta (state.repo_path), no el slug ni
  // el placeholder: regresión #122 en el estado post-init.
  await expect(page.locator('#repopath')).toContainText('sf-autodetect-');
  await page.screenshot({ path: join(SHOT_DIR, '06-autodetect-inicio.png'), fullPage: true });
}, { timeout: 120_000 });

test('se puede agregar una idea (seed) sin repo explícito', async ({ page }) => {
  await page.goto(serverUrl);
  await page.locator('button[data-tab="ideas"]').click();
  await page.locator('#ideaText').fill('Idea E2E: auto-detección sin repo explícito (#122)');
  await page.locator('#ideaBtn').click();
  await expect
    .poll(async () => {
      const state = await getState(page);
      const seeds = (state.seeds as Array<{ text: string }>) || [];
      return seeds.some((seed) => seed.text.includes('auto-detección sin repo explícito'));
    }, { timeout: 30_000 })
    .toBe(true);
}, { timeout: 120_000 });

test('el intake lee el repo correctamente (degradando con nota si gh falla)', async ({ page }) => {
  await page.goto(serverUrl);
  await page.locator('.docktab[data-tab="intake"]').click();
  // loadRepo pliega la tarjeta de arranque cuando ya hay estado (init previo en
  // otro test) y #intakeBtn vive dentro de ella: la reabrimos con «Ajustes».
  await expect(page.locator('#configToggle')).toHaveAttribute('aria-expanded', 'false', { timeout: 15_000 });
  await page.locator('#configToggle').click();
  await expect(page.locator('#intakeBtn')).toBeVisible();
  await page.locator('#intakeBtn').click();
  // Contra el repo fake las fuentes gh fallan, pero intake es resiliente:
  // escribe state.inventory con notas en lugar de romper el bucle.
  await expect
    .poll(async () => Boolean((await getState(page)).inventory), { timeout: 60_000 })
    .toBe(true);
  await page.screenshot({ path: join(SHOT_DIR, '07-autodetect-intake.png'), fullPage: true });
}, { timeout: 120_000 });