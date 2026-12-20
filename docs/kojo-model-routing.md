# Kojo Model Routing — Referencia de modelos NaN.builders

## Arquitectura de tiers

Kojo usa un modelo de **capas**: cada rol se asigna a un tier y cada tier tiene un modelo principal con fallback.

| Tier | Rol principal | Modelo | Fallback | Coste típico |
|------|--------------|--------|----------|--------------|
| `fast` | Subagentes, tareas rutinarias | `mimo-v2.6-flash` | `deepseek-v4-flash` | ~0.6 cr |
| `strong` | Orchestrator, Goal Critic, Code Review | `glm5.3` | `deepseek-v4-pro` | ~11.5 cr |
| `ultra` | Tareas de máxima complejidad | `kimi-k3.1-pro` | `gpt-6-astra` | ~19.9 cr |

## Modelo por tarea (decision matrix)

| Tarea | Tier | Modelo | Por qué |
|-------|------|--------|---------|
| Triage de issues | `fast` | `mimo-v2.6-flash` | Rápido, barato, tool calling |
| Fix bug simple | `fast` | `mimo-v2.6-flash` | No necesita reasoning profundo |
| Implement feature | `fast` | `mimo-v2.6-flash` | Escribir código es tarea de subagentes |
| Code review | `strong` | `glm5.3` | Requiere comprensión contextual amplia |
| Security audit | `strong` | `glm5.3` | Pattern detection + reasoning |
| Refactor complejo | `strong` | `glm5.3` | Long-horizon agentic task |
| Goal critic | `strong` | `glm5.3` | Verificación estricta |
| Orchestrator | `strong` | `glm5.3` | Decidir flujo de tareas |
| Risk classifier | `fast` | `mimo-v2.6-flash` | Clasificación binaria/simple |
| NL→Schedule | `fast` | `mimo-v2.6-flash` | Natural language a cron |
| Memory search | `fast` | `mimo-v2.6-flash` | Búsqueda y resumen |

## Modelos NaN.builders — ficha técnica completa

### Tier fast (caché bajo, alto throughput)

| Modelo | Input/1M | Output/1M | Cache-read/1M | Cache-write/1M | Typical cr | Context | Modalidades |
|--------|----------|-----------|---------------|----------------|------------|---------|-------------|
| **mimo-v2.6-flash** | 0.30 | 0.60 | 0.15 | 0.60 | 0.6 | 131k | text, image, audio |
| deepseek-v4-flash | 0.27 | 0.70 | 0.067 | 0.27 | 1.1 | 128k | text, image |
| glm5.3-flash | 0.40 | 0.80 | 0.40 | 0.80 | 1.4 | 128k | text |
| qwen3.8-flash | 0.55 | 1.10 | 0.44 | 1.10 | 1.9 | 256k | text |
| hy4-flash | 0.27 | 0.70 | 0.20 | 0.60 | 1.1 | 128k | text |

### Tier strong (razonamiento profundo)

| Modelo | Input/1M | Output/1M | Cache-read/1M | Cache-write/1M | Typical cr | Context | Modalidades |
|--------|----------|-----------|---------------|----------------|------------|---------|-------------|
| **glm5.3** | 0.40 | 1.60 | 0.40 | 1.60 | 11.5 | 1M | text |
| glm5.4 | 0.50 | 2.00 | 0.50 | 2.00 | ~14 | 128k | text |
| deepseek-v4-pro | 1.10 | 4.40 | 0.33 | 1.10 | 7.7 | 256k | text, image |
| hy4 | 0.70 | 2.80 | 0.40 | 0.60 | 5.5 | 128k | text |
| kimi-k3.1-pro | 1.50 | 6.00 | 1.50 | 15.0 | 19.9 | 256k | text, image |
| qwen4-max | 2.30 | 9.20 | 1.84 | 9.20 | 14.3 | 131k | text |
| gpt-6-astra | premium | premium | premium | premium | — | 128k | text |
| claude-opus-5.5 | premium | premium | premium | premium | — | 200k | text, image |

### Tier ultra (frontier reasoning)

| Modelo | Input/1M | Output/1M | Typical cr | Uso recomendado |
|--------|----------|-----------|------------|-----------------|
| kimi-k3.1-pro | 1.50 | 6.00 | 19.9 | Frontier reasoning, tareas imposibles para strong |
| gpt-6-astra | premium | premium | — | Si se necesita GPT sin razonamiento expuesto |
| claude-opus-5.5 | premium | premium | — | Si se necesita Claude para creatividad/planificación |

### Modelos gratuitos (prototipos)

| Modelo | Input/1M | Output/1M | Uso |
|--------|----------|-----------|-----|
| gemma4 | gratis | gratis | Prototipos, testing, validation |
| qwen4-35b-a3b | gratis | gratis | Prototipos, testing, validation |

## Caché de NaN.builders

Caché importante: **MiMo Flash tiene cache a 2% del input** — la más barata, pero requiere prompts bien estructurados para que haya hits de caché.

**Estrategias para maximizar caché**:
1. **Template fijo**: Usar siempre el mismo formato de prompt para tareas similares
2. **Variables al final**: El template fijo va primero, las variables del repo al final
3. **Modelos con buen ratio cache**:
   - glm5.3: cache-read 100% del input, cache-write 100% → ideal para prompts con template fijo
   - Mimo: cache-write solo 2% → muy barato si hay cache-hit, pero raro que haya hit

**Ejemplo de estructura para caché**:

```
# Template (siempre igual, entra en caché)
Eres un agente de código. Tarea: {task_type}.
Repositorio: {repo}.
Rama: {branch}.

# Variables (cambian cada turno, fuera de caché)
## Código relevante
{relevant_code_snippets}

## Errores observados
{error_messages}
```

## Coste estimado por sesión

| Escenario | % fast | % strong | Cr/session típica | Sessions/1000cr |
|-----------|--------|----------|-------------------|-----------------|
| Ligero | 95% | 5% | ~2 cr | ~500 |
| Balanceado | 70% | 30% | ~8 cr | ~125 |
| Medio | 50% | 50% | ~15 cr | ~66 |
| Heavy (solo strong) | 0% | 100% | ~25 cr | ~40 |

1,000 créditos ≈ 26€.

## Comandos de validación

```bash
# Verificar conectividad con NaN
kojo doctor

# Ejecutar en modo embedded (directo a NaN)
kojo run --repo .

# Ejecutar evals para comparar tiers
kojo eval --engine kojo --tier fast
kojo eval --engine kojo --tier strong

# Ejecutar con replay (mock, sin coste)
kojo run --gateway replay --repo .

# Ejecutar con modelo gratuito (testing)
# Configurar tier fast → gemma4 en kojo.yaml temporal
```

## Instalación

### Variables de entorno

```bash
# Opciones de API key de NaN.builders
export NAN_API_KEY="nan-xxxxx"

# Para usar un proxy externo en lugar de embedded:
# KOJO_GATEWAY_URL=http://localhost:8080/v1
```

### Verificar instalación

```bash
# Ver que ambos tiers responden
kojo doctor

# Ver config actual
kojo config show

# Ver budgets
kojo config budgets
```

### Actualizar config runtime

```bash
# Ajustar precios según tokens reales observados
kojo config set models.tiers.fast.price.input_per_mtok 0.000200

# Ajustar max_steps por skill
kojo config set skills."<skill-name>".max_steps 30

# Ver fallback chain
kojo config show models.tiers.fast.fallbacks
```

## Referencias

- NaN Models: https://nan.builders/docs/models
- NaN Model Guide: https://nan.builders/model-guide
- NaN Choose a Model: https://nan.builders/docs/choose-a-model
- Kojo Models: https://xavidop.github.io/kojo/docs/models/
- Kojo Agents: https://xavidop.github.io/kojo/docs/agents/