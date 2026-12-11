import { test, expect } from '@playwright/test';
import { execSync, spawn, type ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFileSync, mkdirSync, rmSync } from 'node:fs';

// Repo raíz del checkout (el config de Playwright se ejecuta desde aquí).
const ROOT = process.cwd();
const SERVER_MJS = join(
  ROOT, 'com.github.copilot', 'extensions', 'software-factory', 'runner', 'server.mjs',
);
const SHOT_DIR = join(ROOT, 'artifacts', 'e2e');

let repoDir = '';
let serverUrl = '';
let serverProc: ChildProcess | null = null;
let token = '';

// Repo git temporal con remote origin fake (detectable offline por deriveGithubRepo).
function createTempRepo(): string {
  const dir = join(tmpdir(), `sf-e2e-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'README.md'), '# e2e\n');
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

// Arranca el servidor standalone en un puerto aleatorio y devuelve su URL
// (el servidor imprime "Software Factory panel: <url>/ (repo <ruta>)" en stdout).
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

async function getState(page: import('@playwright/test').Page): Promise<Record<string, unknown>> {
  const resp = await page.request.get(`${serverUrl}/state`, { headers: { 'x-sf-token': token } });
  return (await resp.json()) as Record<string, unknown>;
}

test.beforeAll(async () => {
  mkdirSync(SHOT_DIR, { recursive: true });
  repoDir = createTempRepo();
  serverUrl = await startServer(repoDir);
  // CSRF token necesario para /state y POST /action. (#381: /events ya no usa el token
  // de instancia; el canvas pide un ticket en POST /events-ticket.)
  const resp = await fetch(`${serverUrl}/token`);
  token = ((await resp.json()) as { token: string }).token;
});

test.afterAll(async () => {
  serverProc?.kill();
  serverProc = null;
  // Auditoría: el repo git temporal no se borraba y quedaba huérfano por ejecución.
  if (repoDir) rmSync(repoDir, { recursive: true, force: true });
});

test('canvas carga sin errores', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console: ${msg.text()}`);
  });

  await page.goto(serverUrl);
  await expect(page.locator('#initBtn')).toBeVisible();
  // Espera determinista a que /state haya cargado (en vez de un timeout fijo que
  // podía dejar escapar errores tardíos).
  await expect
    .poll(() => page.locator('#repopath').textContent().then((t) => t ?? ''), { timeout: 20_000 })
    .toContain('Carpeta local:');

  expect(errors, `errores de consola/página:\n${errors.join('\n')}`).toEqual([]);
  await page.screenshot({ path: join(SHOT_DIR, '01-canvas-loads.png'), fullPage: true });
});

test('auto-detección del repo desde el remote origin', async ({ page }) => {
  await page.goto(serverUrl);
  await page.locator('#detectBtn').click();
  // autofill() rellena #ghrepo con owner/repo derivado del remote (offline).
  await expect(page.locator('#ghrepo')).toHaveValue('fake/e2e-repo', { timeout: 20_000 });
  await page.screenshot({ path: join(SHOT_DIR, '02-repo-autodetect.png') });
});

test('flujo init → idea → intake vía runner', { timeout: 180_000 }, async ({ page }) => {
  await page.goto(serverUrl);

  // ── init ──
  await page.locator('#ghrepo').fill('fake/e2e-repo');
  await page.locator('#initBtn').click();
  await expect
    .poll(async () => (await getState(page)).status as string, { timeout: 30_000 })
    .not.toBe('missing');

  // ── idea ──
  await page.locator('button[data-tab="ideas"]').click();
  await page.locator('#ideaText').fill('E2E: verificar el bucle completo de la fábrica');
  await page.locator('#ideaBtn').click();
  await expect
    .poll(async () => {
      const state = await getState(page);
      const seeds = (state.seeds as Array<{ text: string }>) || [];
      return seeds.some((seed) => seed.text.includes('E2E'));
    }, { timeout: 30_000 })
    .toBe(true);

  // ── intake ──
  // Las fuentes gh fallan contra el repo fake, pero intake degrada a [] con nota
  // y escribe state.inventory igualmente (cmdIntake es resiliente).
  // Tras init, el handler de acción pliega la tarjeta de arranque (app.mjs) y
  // #intakeBtn vive dentro: la reabrimos con «Ajustes» antes de pulsarla.
  await expect(page.locator('#configToggle')).toHaveAttribute('aria-expanded', 'false', { timeout: 15_000 });
  await page.locator('#configToggle').click();
  await expect(page.locator('#intakeBtn')).toBeVisible();
  await page.locator('.docktab[data-tab="intake"]').click();
  await page.locator('#intakeBtn').click();
  await expect
    .poll(async () => Boolean((await getState(page)).inventory), { timeout: 60_000 })
    .toBe(true);

  await page.screenshot({ path: join(SHOT_DIR, '03-init-idea-intake.png'), fullPage: true });
});