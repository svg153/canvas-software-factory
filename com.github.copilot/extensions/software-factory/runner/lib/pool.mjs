// Concurrencia acotada para operaciones de I/O con procesos externos (`gh`, `git`).
//
// Escala (#331): con cientos de issues, `sf next` hacía una llamada `gh` por PR y por
// objetivo de dependencia **en serie** (~75 subprocesos de 0,5–0,8 s ⇒ ~50 s). El mismo
// cálculo con `--dry`, sin I/O, tarda ~100 ms. Ejecutar en paralelo con un tope evita
// saturar `gh` y reduce la latencia casi linealmente con el límite.

export const DEFAULT_CONCURRENCY = 8;

/**
 * Aplica `fn` a cada elemento con como máximo `limit` ejecuciones simultáneas.
 * Preserva el orden de los resultados y propaga el primer error (cancelando el
 * lanzamiento de trabajo nuevo: los workers en curso terminan su iteración).
 *
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
export async function mapPool(items, limit, fn) {
  const list = Array.isArray(items) ? items : [];
  const size = Math.max(1, Math.floor(Number(limit) || 1));
  if (typeof fn !== "function") throw new Error("mapPool: fn es obligatorio");
  const results = new Array(list.length);
  if (!list.length) return results;
  let cursor = 0;
  let failure = null;
  const worker = async () => {
    while (!failure) {
      const index = cursor++;
      if (index >= list.length) return;
      try {
        results[index] = await fn(list[index], index);
      } catch (error) {
        failure = failure || error;
        return;
      }
    }
  };
  const workers = Array.from({ length: Math.min(size, list.length) }, () => worker());
  await Promise.all(workers);
  if (failure) throw failure;
  return results;
}
