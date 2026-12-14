```mermaid

---
config:
  theme: base
  fontSize: 16
  themeVariables:
    fontSize: "16px"
    darkMode: true
    background: "#0A0E12"
    primaryColor: "#121A20"
    primaryTextColor: "#FFFFFF"
    primaryBorderColor: "#3ED6C4"
    secondaryColor: "#121A20"
    secondaryTextColor: "#FFFFFF"
    tertiaryColor: "#0A0E12"
    tertiaryTextColor: "#FFFFFF"
    textColor: "#FFFFFF"
    lineColor: "#3ED6C4"
    clusterBkg: "#0A0E12"
    clusterBorder: "#3ED6C4"
  flowchart:
    curve: basis
    nodeSpacing: 25
    rankSpacing: 50
---
flowchart TB
    V["👤 Visitante"]
    U["👤 Usuario autenticado"]

    subgraph DIFF["Sistema Diff"]
        direction LR

        subgraph ACC["Acceso y gestión de cuenta"]
            direction TB

            A1(["Consultar portada del producto"])
            A2(["Crear cuenta"])
            A3(["Iniciar sesión"])
            A4(["Verificar correo"])
            A5(["Recuperar o restablecer contraseña"])
            A6(["Gestionar cuenta y cerrar sesión"])

            A1 ~~~ A2
            A2 ~~~ A3
            A3 ~~~ A4
            A4 ~~~ A5
            A5 ~~~ A6
        end

        subgraph APR["Aprendizaje, comunidad y preparación"]
            direction TB

            C1(["Explorar la Academia"])
            C2(["Consultar ranking regional o universitario"])
            C3(["Optar por aparecer en el ranking"])
            C4(["Preparar una partida manualmente"])
            C5(["Conectar el cliente para preparación en vivo"])

            C1 ~~~ C2
            C2 ~~~ C3
            C3 ~~~ C4
            C4 ~~~ C5
        end

        subgraph ENT["Riot, rendimiento y entrenamiento"]
            direction TB

            R1(["Consultar dashboard y resumen personal"])
            R2(["Configurar perfil y preferencias"])
            R3(["Vincular o sincronizar cuenta de Riot"])
            R4(["Consultar historial, detalle y análisis de partidas"])
            R5(["Consultar debilidades detectadas"])
            R6(["Crear revisiones y consultar metas por rol"])
            R7(["Consultar o generar plan semanal"])
            R8(["Marcar ejercicios como completados"])
            R9(["Conversar con el coach"])

            R1 ~~~ R2
            R2 ~~~ R3
            R3 ~~~ R4
            R4 ~~~ R5
            R5 ~~~ R6
            R6 ~~~ R7
            R7 ~~~ R8
            R8 ~~~ R9
        end
    end

    %% Funcionalidades del visitante
    V --- A1
    V --- A2
    V --- A3
    V --- A4
    V --- A5

    %% Gestión de la cuenta autenticada
    U --- A6

    %% Aprendizaje, comunidad y preparación
    U --- C1
    U --- C2
    U --- C3
    U --- C4
    U --- C5

    %% Riot, rendimiento y entrenamiento
    U --- R1
    U --- R2
    U --- R3
    U --- R4
    U --- R5
    U --- R6
    U --- R7
    U --- R8
    U --- R9

    %% Estilos de actores y casos de uso
    classDef actor fill:#121A20,stroke:#3ED6C4,color:#FFFFFF,stroke-width:2px;
    classDef caso fill:#121A20,stroke:#3ED6C4,color:#FFFFFF,stroke-width:1.5px;

    class V,U actor;
    class A1,A2,A3,A4,A5,A6 caso;
    class C1,C2,C3,C4,C5 caso;
    class R1,R2,R3,R4,R5,R6,R7,R8,R9 caso;

    %% Estilos de los módulos
    style DIFF fill:#0A0E12,stroke:#3ED6C4,color:#FFFFFF
    style ACC fill:#121A20,stroke:#3ED6C4,color:#FFFFFF
    style APR fill:#121A20,stroke:#3ED6C4,color:#FFFFFF
    style ENT fill:#121A20,stroke:#3ED6C4,color:#FFFFFF

```