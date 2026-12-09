// Concurrencia acotada (#331): `sf next` hacía una llamada `gh` por PR y por objetivo
// de dependencia en serie (~50 s con 500 issues). `mapPool` paraleliza con un tope.
import test from "node:test";
import assert from "node:assert/strict";

import { mapPool, DEFAULT_CONCURRENCY } from "../lib/pool.mjs";

test("mapPool: preserva el orden de los resultados aunque terminen desordenados", async () => {
  const delays = [30, 5, 20, 1, 10];
  const out = await mapPool(delays, 5, async (ms, i) => {
    await new Promise((r) => setTimeout(r, ms));
    return i;
  });
  assert.deepEqual(out, [0, 1, 2, 3, 4]);
});

test("mapPool: nunca supera el límite de concurrencia", async () => {
  let active = 0;
  let peak = 0;
  await mapPool(
    Array.from({ length: 20 }, (_, i) => i),
    4,
    async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active -= 1;
      return true;
    },
  );
  assert.ok(peak <= 4, `pico ${peak} > límite 4`);
  assert.equal(peak, 4, "aprovecha el límite (no serializa)");
});

test("mapPool: lista vacía, límite inválido y propagación de errores", async () => {
  assert.deepEqual(await mapPool([], 8, async () => 1), []);
  // Un límite inválido o < 1 se normaliza a 1 (serial) en vez de lanzar.
  assert.deepEqual(await mapPool([1, 2], 0, async (n) => n * 2), [2, 4]);
  await assert.rejects(
    () =>
      mapPool([1, 2, 3], 2, async (n) => {
        if (n === 2) throw new Error("boom");
        return n;
      }),
    /boom/,
  );
});

test("mapPool: el límite por defecto es conservador para no saturar gh", () => {
  assert.ok(DEFAULT_CONCURRENCY >= 2 && DEFAULT_CONCURRENCY <= 16, String(DEFAULT_CONCURRENCY));
});
