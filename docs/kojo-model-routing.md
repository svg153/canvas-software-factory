# Kojo Model Routing — Referencia completa de modelos NaN.builders

## Arquitectura de perfiles

Kojo soporta **dos perfiles de configuración** que puedes alternar según el proyecto:

| Perfil | strong model | Uso recomendado |
|--------|--------------|-----------------|
| `perfil-economia` | glm5.4 (~7.2 cr/1M) | Projects pequeños, alto throughput |
| `perfil-potencia` | **qwen4-max ILIMITADO** | Code review, security audit, repos grandes |

**Distribución objetivo (ambos perfiles):**
- 90% fast tier
- 8% strong tier  
- 2% ultra tier

## Modelos por tarea (decision matrix)

| Tarea | Tier | Modelo | Por qué |
|-------|------|--------|---------|
| Triage de issues | `fast` | `claude-haiku-5-5` | Más barato, rápido, tool calling |
| Fix bug simple | `fast` | `claude-haiku-5-5` | No necesita reasoning profundo |
| Implement feature | `fast` | `claude-haiku-5-5` | Código es tarea de subagentes |
| Code review | `strong` | `qwen4-max` (potencia) | **ILIMITADO** → revisar cualquier diff |
| Security audit | `strong` | `qwen4-max` (potencia) | Pattern detection + reasoning |
| Refactor complejo | `strong` | `qwen4-max` (potencia) | Long-horizon agentic task |
| Goal critic | `strong` | glm5.4 / qwen4-max | Verificación estricta |
| Orchestrator | `strong` | glm5.4 / qwen4-max | Decidir flujo de tareas |
| Risk classifier | `fast` | `claude-haiku-5-5` | Clasificación binaria |
| NL→Schedule | `fast` | `claude-haiku-5-5` | Natural language a cron |
| Memory search | `fast` | `claude-haiku-5-5` | Búsqueda y resumen |

## Datos reales del dashboard — 18 modelos

### Tier fast (más baratos, alto throughput)

| Modelo | Input/1M cr | Output/1M cr | Typical cr/1M | Tokens/1000cr | Context | Notas |
|--------|-------------|--------------|---------------|---------------|---------|-------|
| **claude-haiku-5-5** | 5 | 25 | **0.5** | **1,953M** | 128k | Más barato, tool+reasoning+vision+audio |
| **mimo-v2.6-flash** | 7 | 14 | **0.6** | **1,666M** | 1M | Omnimodal (text+image+audio) |
| deepseek-v4-flash (4.1-1214) | 10.5 | 42 | 1.1 | 930M | 1M | Muy eficiente y potente, tool+reasoning |
| hy4-flash | 10.5 | 42 | 1.1 | 930M | 1M | Tencent, similar a DeepSeek |
| glm5.3-flash | 5.25 | 17.5 | 1.4 | 706M | 128k | GLM para agents y coding |
| qwen3.8-flash | 10.12 | 31.73 | 2.6 | 380M | 1M | Qwen para tareas cotidianas |

### Tier strong (razonamiento profundo)

| Modelo | Input/1M cr | Output/1M cr | Typical cr/1M | Tokens/1000cr | Context | Notas |
|--------|-------------|--------------|---------------|---------------|---------|-------|
| **qwen4-max** | 70.65 | 212 | 14.3 | 69.9M | 1M | **ILIMITADO** ← game changer |
| glm5.4 | 70 | 220 | **7.2** | 139M | 1M | Siempre reasoning, ZDR, external |
| deepseek-v4-pro (0813) | 86.13 | 258.39 | 10.0 | 99.9M | 1M | Large reasoning y coding |
| gpt-6.1-terra | 50 | 250 | 5.1 | 195M | 1M | OpenAI, herramientas via /v1/responses |
| hy4 | 41.7 | 125.05 | 5.5 | 181M | 1M | Tencent, long documents |
| glm5.3 | 49 | 154 | 11.5 | 87.3M | 1M | "Coding agents and long-horizon" |
| gpt-6.1-sol | 100 | 500 | 10.2 | 97.6M | 1M | Frontier reasoning, tools via /v1/responses |
| kimi-k3.1-pro | 100 | 500 | 19.9 | 50.3M | 1M | Frontier reasoning, Moonshot |
| claude-sonnet-5.5 | 100 | 500 | 10.2 | 97.6M | 1M | Claude para agents y coding |
| claude-opus-5.5 | 200 | 1,000 | 20.5 | 48.8M | 1M | Claude más potente, carísimo |
| gpt-6-astra | 500 | 2,500 | 51.2 | 19.5M | 1M | Máximo GPT, solo si nada más funciona |
| qwen3.8-max | 120 | 360 | 24.2 | 41.2M | 1M | Mayor Qwen 3.8, hard reasoning |

### Resumen por coste típico (créditos por 1M tokens)

| Rango | Modelo | Uso recomendado |
|-------|--------|-----------------|
| 0.5 cr | claude-haiku-5-5 | Fast default, subagentes |
| 0.6 cr | mimo-v2.6-flash | Omnimodal fast, vision tasks |
| 1.1 cr | deepseek-v4-flash | Fast fallback, código general |
| 1.1 cr | hy4-flash | Fast alternative |
| 1.4 cr | glm5.3-flash | Fast, agents rápidos |
| 2.6 cr | qwen3.8-flash | Tareas cotidianas fast |
| 5.1 cr | gpt-6.1-terra | Strong alternativo, OpenAI |
| 5.5 cr | hy4 | Long documents, agents |
| 7.2 cr | glm5.4 | Strong, always reasoning |
| 10.0 cr | deepseek-v4-pro | Strong, coding heavy |
| 10.2 cr | gpt-6.1-sol | Ultra razonable |
| 10.2 cr | claude-sonnet-5.5 | Strong/ultra, coding |
| 11.5 cr | glm5.3 | Strong, long-horizon |
| 14.3 cr | **qwen4-max** | **ILIMITADO** ← siempre strong |
| 19.9 cr | kimi-k3.1-pro | Ultra frontier |
| 20.5 cr | claude-opus-5.5 | Ultra, máxima creatividad |
| 24.2 cr | qwen3.8-max | Ultra, hard reasoning |
| 51.2 cr | gpt-6-astra | Ultra extremo, último recurso |

## Qwen 4 — ILIMITADO

**qwen4-max** es el modelo ilimitado de NaN.builders:
- Sin límite de tokens por uso ni por día
- Ideal para: code review extenso, documentation analysis, security audit, cualquier tarea que necesite analizar mucho código
- Coste: 70.65 cr input/1M, 212 cr output/1M, ~14.3 cr típico
- **Pero al ser ilimitado**, puedes usarlo para todo lo strong sin miedo a rate limits
- Cache-write ultra-barato: 3.55 cr/1M (el más barato de los large)

## DeepSeek V4-Flash (4.1-1214)

**deepseek-v4-flash** es la versión 4.1 (fecha de release 1214):
- Muy eficiente y potente — no es el "flash básico"
- 10.5 cr input/1M, 42 cr output/1M, ~1.1 cr típico
- 930M tokens por 1,000 créditos
- 1M context, tool calling, reasoning, vision
- Usar como fallback del tier fast cuando se necesita más capacidad que Haiku

## Caché de NaN.builders

El caching es clave para estirar créditos. Cada modelo tiene diferente costo de cache-write:

| Modelo | Cache-write/1M cr | Nota |
|--------|-------------------|------|
| deepseek-v4-flash | 0.21 | El más barato absoluto |
| hy4-flash | 0.21 | El más barato absoluto |
| qwen4-max | 3.55 | Más barato de los large |
| deepseek-v4-pro | 2.87 | Bien |
| glm5.3 | 9.10 | Bueno |
| claude-haiku-5-5 | 6.25 | Moderado |
| qwen3.8-flash | 10.00 | Moderado |
| gpt-6.1-terra | 62.50 | Carísimo, usar con moderación |

**Estrategias para maximizar caché**:
1. **Template fijo**: Usar siempre el mismo formato de prompt para tareas similares
2. **Variables al final**: El template fijo va primero, las variables del repo al final
3. **Modelos con mejor ratio cache**:
   - deepseek-v4-flash: cache-write 0.21 cr/1M → ideal para reusar contextos largos
   - qwen4-max: cache-write 3.55 cr/1M → muy barato para ser large

## Coste estimado por sesión (con tu configuración real)

Con 9,933.7 créditos restantes:

| Escenario | % fast | % strong | % ultra | Cr/session típica | Sessions/9933cr |
|-----------|--------|----------|---------|-------------------|-----------------|
| Ligero (95/5/0) | 95% | 5% | 0% | ~2 cr | ~4,966 |
| Medido (90/8/2) | 90% | 8% | 2% | ~5 cr | ~1,986 |
| Balanceado (70/25/5) | 70% | 25% | 5% | ~15 cr | ~662 |
| Heavy (50/40/10) | 50% | 40% | 10% | ~30 cr | ~331 |

## Cambiar entre perfiles

### Desde el dashboard Kojo
1. Settings → Models → edit tiers
2. Cambiar modelo del tier `strong`
3. Guardar

### Desde la CLI
```bash
# Aplicar perfil economía
kojo config apply --file settings/models.yaml

# O editar manualmente los tiers en el dashboard
```

### Desde código (referencia)
Comentar/descomentar en `settings/models.yaml` los bloques `settings.models.tiers` según el perfil deseado.

## Comandos de validación

```bash
# Verificar conectividad con NaN
kojo doctor

# Ejecutar en modo embedded (directo a NaN)
kojo run --repo .

# Ejecutar con replay (mock, sin coste)
kojo run --gateway replay --repo .
```

## Instalación

### Variables de entorno

```bash
# API key de NaN.builders (ya configurada en tu cuenta)
export NAN_API_KEY="nan-xxxxx"

# Para usar un proxy externo en lugar de embedded:
# KOJO_GATEWAY_URL=http://localhost:8080/v1
```

## Referencias

- NaN Models: https://nan.builders/docs/models
- NaN Dashboard: https://nan.builders/dashboard
- Kojo Models: https://xavidop.github.io/kojo/docs/models/
- Kojo Agents: https://xavidop.github.io/kojo/docs/agents/
