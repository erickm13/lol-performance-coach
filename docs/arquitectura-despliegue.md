# Arquitectura de despliegue en AWS

Este diagrama complementa la [arquitectura lógica](arquitectura.md): distingue el navegador del usuario, los servidores HTTP, la aplicación alojada en Amazon EC2, los módulos del backend, PostgreSQL en Amazon RDS y los servicios externos.

**Estado de la información:** EC2 y RDS corresponden al despliegue indicado por el equipo. El código confirma Next.js sobre Node.js y la API Deno/Hono, con puertos predeterminados 3000 y 8000. La configuración que atiende el puerto público 80 y la URL pública de la API todavía deben comprobarse en EC2; las conexiones discontinuas representan esas rutas pendientes de verificar.

```mermaid
%%{init: {"theme": "base", "fontFamily": "IBM Plex Sans, Arial, sans-serif", "themeVariables": {"background": "#0a0e12", "primaryColor": "#131a21", "primaryTextColor": "#e7eef0", "primaryBorderColor": "#3ed6c4", "lineColor": "#3ed6c4", "secondaryColor": "#131a21", "tertiaryColor": "#0a0e12", "clusterBkg": "#0a0e12", "clusterBorder": "#223038", "titleColor": "#e7eef0", "edgeLabelBackground": "#0a0e12", "fontFamily": "IBM Plex Sans, Arial, sans-serif", "fontSize": "18px"}, "flowchart": {"curve": "basis", "nodeSpacing": 24, "rankSpacing": 36, "htmlLabels": true, "useMaxWidth": true}}}%%
flowchart LR
    BROWSER["Navegador web<br/>Interfaz React"]

    subgraph AWS["AMAZON WEB SERVICES"]
        direction TB
        subgraph EC2["EC2 · Aplicación web"]
            direction TB
            subgraph FRONTEND["Frontend"]
                direction LR
                HTTP80["Entrada HTTP :80<br/>Servicio por confirmar"]
                WEB["Servidor web<br/>Next.js / Node.js<br/>HTTP interno :3000"]
                HTTP80 <-.->|"Ruta por verificar"| WEB
            end

            subgraph BACKEND["Backend · Deno / TypeScript"]
                direction LR
                API["API REST · Deno.serve / Hono<br/>HTTP interno :8000<br/>Ingesta · métricas · coach"]
                REGLAS["Motor de reglas<br/>Debilidades y plan"]
                API <-->|"Llamada interna"| REGLAS
            end
            FRONTEND ~~~ BACKEND
        end

        subgraph RDS["RDS · Base de datos"]
            DB[("PostgreSQL<br/>Usuarios · partidas<br/>Métricas · planes")]
        end
    end

    subgraph EXTERNOS["SERVICIOS EXTERNOS"]
        direction TB
        RIOT["Riot Games API<br/>Cuentas y partidas"]
        LLM["Groq + Gemini<br/>Chat · plan · mapa"]
        SMTP["Servidor SMTP<br/>Correos de acceso"]
        RIOT ~~~ LLM ~~~ SMTP
    end

    BROWSER <-.->|"HTTP :80 · REST / JSON<br/>Rutas públicas por verificar"| AWS
    EC2 <-->|"Backend · SQL :5432<br/>Drizzle / postgres-js"| RDS
    AWS <-->|"Backend a servicios<br/>HTTPS :443 / SMTP TLS :465"| EXTERNOS

    classDef cliente fill:#131a21,stroke:#7c8b93,color:#e7eef0,stroke-width:2px
    classDef pendiente fill:#131a21,stroke:#d4a45c,color:#e7eef0,stroke-width:2px,stroke-dasharray:5 4
    classDef aplicacion fill:#131a21,stroke:#3ed6c4,color:#e7eef0,stroke-width:2px
    classDef datos fill:#131a21,stroke:#d4a45c,color:#e7eef0,stroke-width:2px
    classDef externo fill:#131a21,stroke:#7c8b93,color:#e7eef0,stroke-width:1.5px

    class BROWSER cliente
    class HTTP80 pendiente
    class WEB,API,REGLAS aplicacion
    class DB datos
    class RIOT,LLM,SMTP externo

    style AWS fill:#0a0e12,stroke:#223038,color:#e7eef0,stroke-width:2px
    style EC2 fill:#0a0e12,stroke:#2a9c8f,color:#3ed6c4,stroke-width:2px
    style FRONTEND fill:#131a21,stroke:#223038,color:#e7eef0
    style BACKEND fill:#131a21,stroke:#223038,color:#e7eef0
    style RDS fill:#0a0e12,stroke:#8c6b36,color:#d4a45c,stroke-width:2px
    style EXTERNOS fill:#0a0e12,stroke:#223038,color:#e7eef0
```

## Presentación en diapositiva

El diagrama se organiza **de izquierda a derecha**: navegador → infraestructura AWS → servicios externos. Las conexiones entre grupos identifican el protocolo; los enlaces invisibles (`~~~`) solo ordenan los bloques y no representan comunicación; las salidas a RDS y a los proveedores corresponden al backend. El esquema usa la paleta de la aplicación, definida en [globals.css](../frontend/app/globals.css): fondo `#0A0E12`, paneles `#131A21`, texto `#E7EEF0`, acentos turquesa `#3ED6C4` y dorado `#D4A45C`. Turquesa identifica la aplicación; dorado destaca RDS y la entrada pendiente de confirmar. Las líneas discontinuas mantienen visibles las rutas de despliegue aún no verificadas.

Para una diapositiva **16:9**, reservar el ancho completo al diagrama y usar fondo `#0A0E12`. Exportarlo como **SVG** conserva la nitidez al escalar. La tipografía configurada es IBM Plex Sans, como en la aplicación, con Arial como alternativa si el visor no dispone de ella.

Archivos exportados del mismo código Mermaid:

- [PNG de 1920 × 1080, listo para insertar en la diapositiva](diagramas/arquitectura-despliegue-horizontal.png).
- [SVG para escalar sin perder nitidez](diagramas/arquitectura-despliegue-horizontal.svg).

La API agrupa visualmente ingesta, cálculo de métricas, integración con IA y acceso a datos. El motor de reglas conserva su propio bloque dentro del backend. Groq y Gemini comparten un bloque para facilitar la lectura; sus funciones y su respaldo se mantienen como se explica en la arquitectura lógica.

## Qué representa cada servidor

| Elemento | Identificación y responsabilidad |
| --- | --- |
| Navegador | Ejecuta la interfaz React y realiza las solicitudes a la API. |
| EC2 | Máquina virtual donde se aloja la aplicación. El servidor HTTP es un programa que corre dentro de ella. |
| Servidor web del frontend | **Next.js sobre Node.js**, iniciado con `next start`; entrega las páginas y los recursos del frontend. El Dockerfile expone el puerto 3000. |
| Servidor HTTP del backend | **`Deno.serve`**, que entrega las peticiones a **Hono** para resolver las rutas REST. Su puerto predeterminado es 8000, configurable mediante `PORT`. |
| Motor de reglas | Módulo interno del backend; no es un servidor independiente ni un componente de PostgreSQL. |
| RDS | Servicio administrado de AWS donde se ubica PostgreSQL, separado de la instancia EC2. El backend se conecta mediante `DATABASE_URL`. |
| Servicios externos | Riot proporciona datos; Groq y Gemini generan explicaciones sobre esos datos; SMTP envía los correos de acceso. |

## Dónde está HTTP en el puerto 80

`HTTP :80` identifica un protocolo y un puerto de escucha; no identifica el software del servidor. En este esquema es la entrada web pública asociada a EC2. Para nombrar correctamente su servidor hay que comprobar qué proceso, contenedor o regla de publicación recibe ese tráfico.

El repositorio **no configura el puerto 80 ni documenta Nginx, Apache u otro proxy**. Su configuración local publica `3000:3000` para Next.js y `8000:8000` para Deno. Por tanto, no permite afirmar qué atiende `:80` en producción.

Antes de presentar el diagrama como descripción completamente verificada del despliegue, resolver estos dos puntos:

1. **Entrada web:** si EC2 publica `80:3000`, el servidor HTTP sigue siendo Next.js/Node.js; el mapeo de puertos no agrega otro servidor. Si existe un proxy, reemplazar el nodo de entrada por su nombre real y sus rutas hacia la aplicación. Convertir las conexiones verificadas en flechas continuas.
2. **Acceso a la API:** comprobar el valor de `NEXT_PUBLIC_BACKEND_URL` usado al construir el frontend. El navegador llama a esa dirección; confirmar si llega directamente al backend o pasa por un proxy. Si pasa por el mismo proxy web, dibujar la ruta navegador → proxy → API, con los puertos reales.

Los puertos 3000, 8000 y 5432 del diagrama son valores predeterminados, no una afirmación de que estén expuestos a Internet. La ubicación en subredes, los grupos de seguridad y la terminación HTTPS deben agregarse cuando se verifique su configuración real.

## Flujo de funcionamiento

1. El navegador solicita la aplicación web y recibe HTML, JavaScript y recursos desde Next.js.
2. La interfaz llama a la API para autenticación, sincronización, consulta del dashboard y entrenamiento.
3. Al vincular o sincronizar una cuenta, el backend consulta Riot, calcula métricas y ejecuta las reglas. Esta ingesta ocurre de forma síncrona dentro de la petición HTTP.
4. Los módulos del backend consultan y guardan datos en PostgreSQL mediante la capa de acceso a datos.
5. Para el coach, el backend envía métricas y contexto a Groq o Gemini y valida sus respuestas. El motor de reglas construye el plan; el modelo agrega su explicación. Si esa generación falla, el plan puede entregarse solo con reglas.
6. La API devuelve los datos al navegador. Las claves de los servicios externos permanecen en el backend.

El diagrama se centra en el flujo de análisis y entrenamiento del diagrama original, e incorpora el correo de autenticación. Otros recursos auxiliares del proyecto, como Data Dragon, los videos de academia y el companion local, quedan fuera de esta vista. Redis y un worker de ingesta no se representan como componentes activos porque esa ejecución asíncrona está prevista como trabajo futuro.

## Evidencia del repositorio

- [Frontend: comando `next start`](../frontend/package.json) y [contenedor Node.js, puerto 3000](../frontend/Dockerfile).
- [Backend: `Deno.serve` y variable `PORT`](../backend/src/main.ts) y [rutas Hono](../backend/src/app.ts).
- [Dirección de la API utilizada por el navegador](../frontend/app/lib/api.ts).
- [Ingesta y métricas](../backend/src/riot/ingest.ts), [reglas](../backend/src/analysis/weaknesses.ts) y [plan de entrenamiento](../backend/src/analysis/trainingPlan.ts).
- [Conexión PostgreSQL mediante `DATABASE_URL`](../backend/src/db/client.ts).
- [Selección y respaldo de proveedores de IA](../backend/src/analysis/llm.ts) y [correo SMTP](../backend/src/email/mailer.ts).
- [Docker Compose local y sus puertos publicados](../docker-compose.yml). Este archivo utiliza PostgreSQL local; no describe por sí mismo el despliegue en RDS.
