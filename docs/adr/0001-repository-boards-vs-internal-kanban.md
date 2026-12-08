# ADR 0001 — Repository boards nativos vs Kanban interno

- **Estado**: aceptado
- **Fecha**: 2026-12-08
- **Issues**: #181 (GF-14), relacionado con #170 (statuses) y #179 (vistas de grafo)
- **Referencias**:
  - https://github.blog/changelog/2026-11-23-issue-statuses-and-repository-boards-are-in-public-preview/
  - https://github.blog/changelog/2026-09-25-personal-saved-views-for-repository-issues-and-more/

## Contexto

GitHub introdujo en preview (noviembre 2026) **issue statuses** y **repository boards**,
además de vistas guardadas de issues. La fábrica ya tiene:

- un Kanban propio derivado del estado (`BOARD_COLUMNS` en `graph.mjs`);
- una capa opcional de GitHub Projects V2 (`syncProjectStatuses`);
- guardias que impiden cierres incidentales al escribir status (`planProjectStatusWrites`,
  `assertExplicitStatusTransition`, #170).

La pregunta es si el Kanban interno debe retirarse a favor de los boards nativos.

## Opciones

| Opción                                                                                  | Pros                                                                                                  | Contras                                                                                |
| --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| A. Retener Kanban interno como vista secundaria y enlazar el board nativo cuando exista | Funciona sin preview ni Project; sin dependencia de permisos; el grafo sigue siendo la vista primaria | Dos superficies (una es enlace, no duplicación)                                        |
| B. Eliminar el Kanban interno                                                           | Una sola superficie                                                                                   | Sin tablero si el preview está desactivado o faltan permisos; exige activar el preview |
| C. Crear/activar Projects automáticamente                                               | Cero configuración                                                                                    | Cambio global implícito, prohibido por la issue                                        |

## Decisión

**Opción A.**

1. El **grafo de dependencias y el árbol de épicas** son la vista primaria (#179).
2. El **Kanban interno** se conserva como vista secundaria opcional; no se elimina.
3. Si el repo tiene un **repository board** nativo accesible, la UI enlaza a él. Si el
   preview está desactivado o faltan permisos, se muestra el Kanban interno y una nota
   explícita; no se intenta activar el preview ni crear Projects.
4. **Ningún drag-and-drop** escribe estado de forma implícita: las transiciones terminales
   siguen exigiendo intención explícita (#170).

## Consecuencias

- No hay dependencia de una feature en preview para operar la fábrica.
- La UI debe mostrar el motivo cuando el board nativo no esté disponible (degradación
  explícita, no silenciosa).
- Una futura integración puede leer vistas guardadas sin duplicar datos; el estado local
  sigue siendo la fuente para el grafo.
