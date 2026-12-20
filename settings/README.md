# Kojo Configuration — NaN.builders model routing

Esta carpeta contiene la configuración para orquestar la flota de modelos de
[NaN.builders](https://nan.builders) en Kojo.

## Estructura

| Archivo | Propósito |
|---------|-----------|
| `models.yaml` | Configuración runtime de tiers (fast/strong/ultra), fallbacks, precios y budgets |
| `goals-example.yaml` | Ejemplo de asignación de model_tier por goal (judge) |

## Archivos de referencia

| Archivo | Contenido |
|---------|-----------|
| `../docs/kojo-model-routing.md` | Referencia completa de modelos NaN + decision matrix |
| `../kojo.yaml` | Configuración principal del gateway NaN (providers, tiers, budgets) |

## Variables de entorno necesarias

```bash
export NAN_API_KEY="nan-xxxxx"
```

## Comandos rápidos

```bash
# Verificar conectividad con NaN
kojo doctor

# Aplicar configuración runtime
kojo config apply --file settings/models.yaml

# Ver config actual
kojo config show

# Ejecutar con replay (mock, sin coste)
kojo run --gateway replay --repo .
```

## Coste estimado (1,000 créditos ≈ 26€)

| Escenario | Cr/session | Sessions/1000cr |
|-----------|------------|-----------------|
| Ligero (95% fast) | ~2 cr | ~500 |
| Balanceado (70/30) | ~8 cr | ~125 |
| Heavy (50/50) | ~15 cr | ~66 |