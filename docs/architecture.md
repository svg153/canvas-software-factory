# Software Factory Architecture Guide

## Overview

Software Factory es una extensión de GitHub Copilot que orquesta un pipeline de desarrollo autónomo en 6 fases: discover → plan → grill → issues → implement → review.

## Componentes

### 1. Canvas Extension

**Ubicación**: `com.github.copilot/extensions/software-factory/`

- **extension.mjs**: Definición del canvas y schema
- **ui.mjs**: Renderizado de la UI
- **app.mjs**: Lógica de la aplicación
- **http.mjs**: Servidor HTTP para endpoints
- **canvas.json**: Manifest del canvas (generado)

### 2. Runner Script

**Ubicación**: `com.github.copilot/extensions/software-factory/runner/`

- **sf.mjs**: CLI principal
- **lib/state.mjs**: Gestión de estado
- **lib/graph.mjs**: Grafo de dependencias
- **lib/prompts.mjs**: Templates de prompts
- **lib/gh.mjs**: Integración GitHub API
- **lib/harnesses.mjs**: Adaptadores de harnesses
- **lib/actions.mjs**: Acciones del canvas

### 3. State Management

**Ubicación**: `.software-factory/`

- **state.json**: Estado principal del factory
- **plan.md**: Plan GSD con waves
- **issues-draft.json**: Drafts de issues
- **results/**: Reportes de fases
- **pending/**: Work orders pendientes
- **events.log**: Log de eventos

## Pipeline de Fases

```mermaid
graph LR
    A[discover] --> B[plan]
    B --> C[grill]
    C --> D[issues]
    D --> E[implement]
    E --> F[review]
    F --> G{complete?}
    G -->|no| A
    G -->|yes| H[done]
```

### Fase 1: Discover

**Objetivo**: Auditoría del repositorio

**Outputs**:
- `r{round}-discover-{n}.md`: Reporte de auditoría
- Inventario de archivos y dependencias

### Fase 2: Plan

**Objetivo**: Crear plan GSD con waves

**Outputs**:
- `plan.md`: Plan con waves y dependencias
- `issues-draft.json`: Drafts de issues

### Fase 3: Grill

**Objetivo**: Crítica del plan

**Outputs**:
- `r{round}-grill-{n}.md`: Reporte de crítica
- Ajustes al plan

### Fase 4: Issues

**Objetivo**: Crear GitHub issues

**Outputs**:
- Issues creados en GitHub
- `issues-draft.json` actualizado con números

### Fase 5: Implement

**Objetivo**: Implementar issues

**Outputs**:
- PRs con código implementado
- Result reports por tarea

### Fase 6: Review

**Objetivo**: Revisar PRs

**Outputs**:
- `r{round}-review-{n}.md`: Reporte de revisión
- Feedback para el siguiente round

## Gestión de Estado

### State Machine

```typescript
interface State {
  status: "running" | "paused" | "completed";
  round: number;
  max_rounds: number;
  phase: "discover" | "plan" | "grill" | "issues" | "implement" | "review";
  tasks: Task[];
  issues: Issue[];
  inventory: Inventory;
  seeds: Seed[];
  prs: PR[];
}
```

### Task Lifecycle

```
pending → awaiting_agent → done/failed
```

### Issue Dependencies

Los issues se organizan en waves. Un issue de wave N depende de todos los issues de waves < N.

```typescript
interface Issue {
  number: number;
  title: string;
  wave: number;
  depends_on: number[];
}
```

## Endpoints HTTP

### GET /state
Obtener estado actual.

### GET /board
Obtener tablero kanban.

### GET /graph
Obtener grafo de dependencias.

### GET /order
Obtener orden de merge.

### POST /action
Ejecutar acción del factory.

## Harnesses

Soporte para múltiples harnesses:
- **copilot**: GitHub Copilot CLI
- **claude**: Anthropic Claude
- **codex**: OpenAI Codex
- **opencode**: OpenCode
- **gemini**: Google Gemini
- **vscode**: VS Code

## Dependencias

### Runtime
- Node.js 20+
- No dependencias en runtime

### Dev
- ESLint 9
- Prettier 3

## Testing

### Test Suite
- **Ubicación**: `runner/test/`
- **Framework**: Node.js test runner
- **Cobertura**: Unit + integration tests

### Ejecutar Tests
```bash
npm test
```

## Deployment

### Instalación
```bash
./install.ps1 -Force
```

### Actualización
```bash
./install.ps1 -Force
```

## Seguridad

- Tokens almacenados en variables de entorno
- No se commitean secretos
- events.log verificado por scripts de seguridad
- Dependabot para actualizaciones automáticas

## Extensibilidad

### Agregar Harness
1. Crear adaptador en `lib/harnesses/`
2. Registrar en `lib/harnesses.mjs`
3. Agregar tests

### Agregar Fase
1. Definir fase en `state.mjs`
2. Agregar prompt en `prompts.mjs`
3. Actualizar UI en `ui.mjs`

## Performance

- State management: O(1) para operaciones básicas
- Graph traversal: O(n) donde n = número de issues
- Event logging: Append-only, O(1)

## Limitaciones Conocidas

1. **Runtime bug**: `invoke_canvas_action` falla con object inputs
   - Workaround: Usar runner script directamente
   - Ver: `docs/known-issues.md`

2. **Implement phase**: No auto-genera tasks
   - Workaround: Crear tasks manualmente en state.json
   - Tracking: Issue #116

## Referencias

- [GitHub Copilot Extensions](https://docs.github.com/copilot)
- [Canvas API Reference](./api-reference.md)
- [Known Issues](./known-issues.md)
