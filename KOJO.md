# Kojo Configuration

Archivos de configuración para orquestar los modelos de [NaN.builders](https://nan.builders)
en Kojo.

## Archivos

| Archivo | Propósito |
|---------|-----------|
| `kojo.yaml` | Gateway configuration: providers, tiers (fast/strong/ultra), fallbacks, budgets |
| `settings/models.yaml` | Runtime settings: model_tier por skill, defaults, budgets |
| `settings/README.md` | Guía de uso de settings |
| `docs/kojo-model-routing.md` | Referencia completa de modelos NaN + decision matrix |

## Arquitectura de tiers

```
┌─────────────────────────────────────────────────────────┐
│                      Orchestrator                       │
│                      strong (GLM 5.3)                   │
└──────────┬──────────────────────────────┬───────────────┘
           │                              │
           ▼                              ▼
  ┌─────────────────┐          ┌──────────────────┐
  │ Subagentes (xN) │          │    Goal Critic   │
  │   fast (MiMo)   │          │  strong (GLM 5.3)│
  └─────────────────┘          └──────────────────┘
           │                              │
           ▼                              ▼
  ┌─────────────────┐          ┌──────────────────┐
  │  Triage, NL→    │          │   Verificación   │
  │  Memory, Class  │          │   de resultados  │
  └─────────────────┘          └──────────────────┘
```

## Modelo por rol

| Rol | Tier | Modelo | Coste típico |
|-----|------|--------|--------------|
| Orchestrator | strong | `glm5.3` | ~11.5 cr |
| Goal Critic | strong | `glm5.3` | ~11.5 cr |
| Code Review | strong | `glm5.3` | ~11.5 cr |
| Security Audit | strong | `glm5.3` | ~11.5 cr |
| Subagentes (tarea general) | fast | `mimo-v2.6-flash` | ~0.6 cr |
| Risk Classifier | fast | `mimo-v2.6-flash` | ~0.6 cr |

## Fallback chain

```
fast:   mimo-v2.6-flash  →  deepseek-v4-flash  →  gemma4 (free)
strong: glm5.3           →  deepseek-v4-pro     →  gemma4 (free)
ultra:  kimi-k3.1-pro    →  gpt-6-astra         →  claude-opus-5.5
```

## Instalación

1. Configurar API key: `export NAN_API_KEY="nan-xxxxx"`
2. Aplicar config: `kojo config apply --file settings/models.yaml`
3. Validar: `kojo doctor`

## Referencias

- NaN Models: https://nan.builders/docs/models
- NaN Model Guide: https://nan.builders/model-guide
- Kojo Models: https://xavidop.github.io/kojo/docs/models/
- Kojo Agents: https://xavidop.github.io/kojo/docs/agents/