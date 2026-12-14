# Dataset de referencia ranked

Este directorio guarda la colección creada por [`scripts/collect_ranked_reference.py`](../../scripts/collect_ranked_reference.py). El objetivo es reunir 50 observaciones de participantes por rol y tier: Bronze, Silver, Gold, Platinum, Emerald y Diamond; roles `TOP`, `JUNGLE`, `MIDDLE`, `BOTTOM` y `UTILITY`. Son apariciones de participantes, no 50 partidas distintas por categoría; una partida puede aportar varias observaciones. Consulta los conteos y el estado actuales en `summary.json` y `manifest.json`.

## Reanudar o reproducir

Desde la raíz del repositorio:

```sh
python3 scripts/collect_ranked_reference.py --resume
```

El runtime requiere Python 3.10+ y Node.js 18+ con `fetch` global. El transporte usa `scripts/riot_fetch.mjs`; no requiere paquetes de terceros de Python ni dependencias npm. El collector busca `RIOT_API_KEY` en el entorno o en el `.env` literal de la raíz y reanuda un estado compatible usando respuestas guardadas en caché. Para una colección independiente, indica un directorio de salida nuevo con `--output-dir`; no reutilices un directorio que tenga un estado incompatible.

## Resultado verificado

La colección está completa: los 30 buckets JSON y sus 30 CSV tienen 50 filas cada uno, para 1.500 pares únicos participante-partida en total, correspondientes a 152 partidas aceptadas. Se guardaron 165 detalles originales; 13 partidas se rechazaron por durar menos de 900 segundos. La auditoría confirmó la igualdad JSON/CSV, trazabilidad a datos originales y semillas, recálculo de métricas y un máximo observado de tres apariciones por jugador y tier (límite: cinco). Consulta la [auditoría final](../verification/ranked-reference/final-dataset-audit.json) y el [registro de 12 casos offline](../verification/ranked-reference/offline-unit.log).

El resumen expandido incorpora 24 indicadores derivados y conserva los conteos, promedios y medianas de las cinco métricas anteriores. El builder offline genera el artefacto compacto de referencias usado por el backend; no requiere nuevas solicitudes a Riot:

```sh
python3 scripts/build_training_benchmarks.py --verify
```

La [verificación guardada](../verification/measurable-training/benchmarks/verification.json) cubrió 1.500 observaciones y 30 celdas rol/rango. El artefacto generado está en [`backend/src/analysis/data/rankedBenchmarks.json`](../../backend/src/analysis/data/rankedBenchmarks.json), con hash de contenido `71de55a3f444d454fc33b5d43a068e73929286e81adea7ffb823a933603dcd7e`; guarda agregados versionados, no nombres, identificadores de participantes ni payloads originales. El [catálogo y las fórmulas](../../docs/metricas-entrenamiento.md) explican los usos y límites de estos valores.

## Archivos

`records/`, `cache/` y `state.json` no están en el repositorio: contienen Riot IDs y PUUID de otros jugadores, y el repositorio es público. Se generan en local al ejecutar el recolector y `.gitignore` los excluye. Sin ellos, `build_training_benchmarks.py --verify` no puede recalcular los agregados; el archivo versionado `rankedBenchmarks.json` sigue siendo la referencia que usa la aplicación.

| Ruta | Contenido |
| --- | --- |
| `records/{TIER}/{ROLE}.json` y `.csv` | Observaciones filtradas por tier y rol. El CSV serializa los campos anidados como JSON. |
| `cache/match_details/{matchId}.json` | Respuesta Match-V5 original; cada registro la referencia en `rawReference`. |
| `cache/league_entries/` y `cache/match_ids/` | Respuestas originales usadas para descubrir cuentas semilla y partidas candidatas. |
| `summary.json` | Conteos por categoría y resumen de 24 métricas; conserva los conteos, promedios y medianas de las cinco métricas anteriores. |
| `manifest.json` | Contrato de selección, estado, conteos, estadísticas de solicitudes y comando de reanudación. |
| `state.json` | Estado de reanudación, asignaciones de partidas, registros y procedencia de semillas. |

Los registros conservan `matchId`, versión/parche, estadísticas del participante y métricas derivadas. `seedProvenance`, `seedDivision`, `seedFetchedAt` y `seedSnapshot` identifican la entrada de liga usada para asignar el tier; `rawReference` enlaza la respuesta original de la partida.

## Selección e interpretación

- Las cuentas semilla provienen de League-V4 `RANKED_SOLO_5x5`, divisiones II y III, consultadas por la ruta `la1`. Los detalles e IDs de partida usan Match-V5 por `americas`.
- Se acepta cola 420, duración de al menos 900 segundos y partidas que no estén marcadas `gameEndedInEarlySurrender=true`. El rol procede de `teamPosition`.
- `rankLabelMethod` es `seed-account-tier`: cada participante aceptado hereda el tier de la cuenta semilla que introdujo la partida. No se consulta el rango individual de cada participante; el tier es una etiqueta de muestreo, no una verificación del rango de todos los jugadores.
- Una persona puede aparecer como máximo cinco veces por tier. Una partida no se reutiliza entre tiers: el primer tier que la procesa conserva su asignación.
- No se solicitan timelines. Por eso `deathsBefore10` queda en `null` y su disponibilidad figura como falsa.

Una ejecución puede quedar parcial si se interrumpe o no logra completar las categorías. Usa `summary.json` y `manifest.json` para verificar el estado y los conteos vigentes; este README describe el contrato, no fija resultados de una ejecución.
