# Software Factory API Reference

## Canvas Actions

### get_state
Obtener el estado actual del factory.

**Input**: Ninguno

**Output**:
```json
{
  "harness": "copilot",
  "model": "",
  "status": "running",
  "round": 2,
  "max_rounds": 3,
  "phase": "implement",
  "phase_index": "5/6",
  "tasks_open": 7,
  "tasks_done": 7,
  "tasks_failed": 0,
  "issues_created": 11,
  "updated_at": "2026-12-04T22:53:39.911Z"
}
```

### init_factory
Inicializar el factory para un repositorio.

**Input**:
```json
{
  "repo": "owner/name",
  "project": 123,
  "project_owner": "owner",
  "rounds": 3,
  "harness": "copilot",
  "model": ""
}
```

### start_factory
Iniciar el factory.

**Input**: Ninguno

### pause_factory
Pausar el factory.

**Input**: Ninguno

### import_issues
Importar issues desde GitHub.

**Input**: Ninguno

## Runner CLI Commands

### init
Inicializar factory para un repositorio.

```bash
node sf.mjs init <repoPath> --repo owner/name [--project NNN] [--project-owner owner] [--rounds 3] [--harness copilot]
```

### idea
Agregar una idea como semilla.

```bash
node sf.mjs idea <repoPath> "texto de la idea"
```

### intake
Ejecutar intake de la idea.

```bash
node sf.mjs intake <repoPath>
```

### start
Iniciar el factory.

```bash
node sf.mjs start <repoPath>
```

### pause
Pausar el factory.

```bash
node sf.mjs pause <repoPath>
```

### status
Ver estado actual.

```bash
node sf.mjs status <repoPath>
```

### next
Obtener la siguiente tarea.

```bash
node sf.mjs next <repoPath>
```

### complete
Completar una tarea.

```bash
node sf.mjs complete <repoPath> <taskId>
```

### pr
Registrar un PR para una tarea.

```bash
node sf.mjs pr <repoPath> <taskId> <prNumber>
```

### issues
Listar issues del factory.

```bash
node sf.mjs issues <repoPath>
```

### advance
Avanzar a la siguiente fase.

```bash
node sf.mjs advance <repoPath> [--dry-run]
```

## State Structure

### .software-factory/state.json

```json
{
  "status": "running",
  "round": 2,
  "max_rounds": 3,
  "phase": "implement",
  "tasks": [
    {
      "id": "r2-implement-08",
      "phase": "implement",
      "status": "done",
      "title": "Implementar #112",
      "prompt": "...",
      "result_file": ".software-factory/results/r2-implement-08.md",
      "completed_at": "2026-12-04T22:57:32.335Z"
    }
  ],
  "issues": [
    {
      "number": 112,
      "title": "...",
      "wave": 0,
      "depends_on": []
    }
  ],
  "inventory": {
    "issues": 11,
    "files": 0
  },
  "seeds": [
    {
      "id": "seed-001",
      "text": "idea del usuario",
      "created_at": "..."
    }
  ],
  "prs": [
    {
      "number": 123,
      "url": "https://github.com/...",
      "round": 2,
      "task_id": "r2-implement-08"
    }
  ]
}
```

## Phases

1. **discover**: Auditoría del repositorio
2. **plan**: Plan GSD con waves
3. **grill**: Crítica del plan
4. **issues**: Creación de GitHub issues
5. **implement**: Implementación de issues
6. **review**: Revisión de PRs

## Waves

Los issues se agrupan en waves:
- **Wave 0**: Fundacionales (ESLint, CI, docs)
- **Wave 1**: Funcionalidad core
- **Wave 2**: Features avanzadas

Issues en waves posteriores dependen de issues en waves anteriores.
