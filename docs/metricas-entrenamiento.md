# Métricas del entrenamiento clasificatorio

La evaluación compara diez partidas SoloQ elegibles de una posición (cola 420, al menos 15 minutos, sin remake) con la referencia del siguiente rango. El catálogo vigente está en [`trainingMetricCatalog.json`](../backend/src/analysis/trainingMetricCatalog.json); las fórmulas de la aplicación, en [`trainingMetricValues.ts`](../backend/src/analysis/trainingMetricValues.ts). La pantalla puede mostrar indicadores sin convertirlos en metas.

## Metas por posición

| Posición | Indicadores que pueden generar metas |
| --- | --- |
| Top | CS/min, muertes/30 min, visión/min, daño a torretas/min |
| Jungla | CS de jungla/min, muertes/30 min, participación en asesinatos, visión/min, daño a campeones/min |
| Mid y ADC | CS/min, muertes/30 min, participación en asesinatos, visión/min, daño a campeones/min |
| Soporte | Muertes/30 min, participación en asesinatos, visión/min o centinelas destruidos/min |

Soporte nunca recibe una meta de CS. El daño a campeones no se filtra por clase de campeón. Como máximo hay cinco metas y una por categoría; se conservan las metas aún no alcanzadas, y se agregan metas nuevas solo donde la evaluación anterior dejó espacio.

Las referencias de rango avanzan así: Hierro → Bronce → Plata → Oro → Platino → Esmeralda → Diamante. En Diamante y rangos superiores no se ofrece esta evaluación.

Una meta nueva requiere una diferencia desfavorable de al menos 10% frente al valor de referencia. Su objetivo queda a mitad de camino entre el valor actual y la referencia; si ambos valores se muestran iguales tras el redondeo, no se crea la meta. La meta de daño a torretas de Top enmarca la práctica como presión segura en el carril lateral.

Al reevaluar, cada meta anterior se marca como alcanzada, mejorada, sin cambio, retrocedida o sin datos; si el valor anterior o actual no está disponible, el resultado es «sin datos». Las metas no alcanzadas conservan su identificador, línea base, objetivo y referencia originales. Si subes de rango, la meta conservada muestra su referencia original como «Referencia guardada»; las metas nuevas usan la referencia del siguiente rango vigente.

## Catálogo de 24 indicadores

Los valores por partida se promedian entre los registros válidos, salvo muertes/30 min, que se calcula como `30 × suma de muertes / suma de minutos`. Las referencias y las muestras de usuario usan las mismas fórmulas. Cada indicador necesita valores en al menos 8 de las 10 partidas; por debajo de ese mínimo queda como `null` y no puede generar una meta. Un cero válido no se considera faltante.

| Indicador | Cálculo o interpretación | Uso |
| --- | --- | --- |
| CS por minuto | Súbditos de línea + neutrales, dividido por minutos | Meta en Top, Mid y ADC |
| CS de jungla por minuto | Súbditos neutrales / minutos | Meta en Jungla |
| Muertes por 30 minutos | Tasa agrupada `30 × muertes / minutos` | Meta; no es una meta de muertes tempranas |
| Muertes por partida | Muertes por juego | Informativo |
| Participación en asesinatos | `(kills + assists) / asesinatos del equipo`; se almacena como fracción 0–1 y se muestra como porcentaje | Meta en Jungla, Mid, ADC y Soporte |
| Visión por minuto | Puntuación de visión / minutos | Meta en los cinco roles |
| Centinelas destruidos por minuto | `wardsKilled / minutos`, precisión de tres decimales | Meta en Soporte |
| Daño a torretas por minuto | Daño a torretas / minutos | Meta en Top |
| Daño a campeones por minuto | Daño total a campeones / minutos | Meta en Jungla, Mid y ADC |
| Oro por minuto | Oro obtenido / minutos | Informativo |
| KDA | `(kills + assists) / max(1, deaths)` | Informativo |
| Daño a campeones por partida | Daño total a campeones | Informativo |
| Porcentaje del daño del equipo | Daño del jugador / daño total de campeones de su equipo | Informativo; requiere datos del equipo completo |
| Daño recibido por minuto | Daño recibido / minutos | Informativo |
| Curación por minuto | Curación total / minutos | Informativo |
| Curación a aliados por minuto | Curación a aliados / minutos | Informativo |
| Escudos a aliados por minuto | Escudos a aliados / minutos | Informativo |
| Control de masas por minuto | Segundos aplicando control / minutos | Informativo |
| Centinelas colocados por minuto | Centinelas colocados / minutos | Informativo |
| Centinelas de control por partida | Centinelas de control comprados | Informativo |
| Dragones por partida | Dragones abatidos | Informativo |
| Barones por partida | Barones abatidos | Informativo |
| Torretas destruidas por partida | Torretas destruidas | Informativo |
| Inhibidores destruidos por partida | Inhibidores destruidos | Informativo |

Un valor real de cero se conserva. Si el dato fuente falta, se muestra «Sin datos»; una métrica necesita datos válidos en al menos 8 de las 10 partidas para calcularse y ser candidata a meta. La participación no está disponible cuando el equipo tiene cero asesinatos. El catálogo no incluye una meta de muertes tempranas; la colección de referencia no solicita timelines.

## Referencia y reproducibilidad

La referencia contiene 50 observaciones por cada combinación de seis rangos (`BRONZE` a `DIAMOND`) y cinco posiciones: 1.500 observaciones, 30 celdas y 152 partidas clasificatorias únicas aceptadas. Se almacenaron 165 detalles; 13 partidas de menos de 15 minutos se descartaron. Cada observación recibe la etiqueta del rango de la cuenta semilla que introdujo la partida; **no se verificó el rango individual de cada participante**.

El archivo compacto de backend [`rankedBenchmarks.json`](../backend/src/analysis/data/rankedBenchmarks.json) contiene agregados, versión y procedencia, no partidas originales ni identificadores de participantes. Su hash de contenido es `71de55a3f444d454fc33b5d43a068e73929286e81adea7ffb823a933603dcd7e`. La [verificación registrada](../output/verification/measurable-training/benchmarks/verification.json) comprueba determinismo, elegibilidad por rol, agregación de muertes, conservación de conteos/promedios/medianas anteriores y que las entradas no cambien. Para regenerar y verificar, ejecuta desde la raíz:

```sh
python3 scripts/build_training_benchmarks.py --verify
```

Los datos de origen, el resultado vigente y los límites de la muestra se describen en [output/ranked-reference/README.md](../output/ranked-reference/README.md).
