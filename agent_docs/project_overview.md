# Project Overview

Onboarding scope, analyzed commit/date, verification limits, and open questions: [latest_session_work.md](latest_session_work.md).

## Purpose and verified architecture

Diff is a Spanish-language League of Legends performance coach for Seminario Profesional 2: link a Riot account, import matches, review performance, detect weaknesses, and practice a weekly plan. Profiles personalize coaching; the UI also provides match review, an editorial Academy, opt-in ranking, and match preparation. Product intent: [README](../README.md), [proposal](../docs/propuesta.md); implemented entry points: [App Router pages](../frontend/app/dashboard), [API mounts](../backend/src/app.ts#L26).

Diff's Next.js/React frontend calls a separate TypeScript/Deno Hono API from the browser. `AppShell` checks `/auth/me`; `apiRequest` includes session cookies and `useResource` redirects 401s to login. The API queries PostgreSQL through Drizzle, runs synchronous ingestion/analysis, and calls external services. Startup applies committed migrations before `Deno.serve`; `/health` checks the database. Sources: [AppShell:10](../frontend/app/components/AppShell.tsx#L10), [apiRequest:6](../frontend/app/lib/useResource.ts#L6), [main.ts:4](../backend/src/main.ts#L4), [app.ts:46](../backend/src/app.ts#L46).

```mermaid
flowchart LR
    Browser[Next.js browser UI] -->|HTTP JSON and session cookie| API[Hono API on Deno]
    API --> DB[(PostgreSQL)]
    API --> Riot[Riot REST APIs]
    API --> Coach[Groq or Gemini]
    API --> Mail[Resend email]
    Browser --> Assets[Data Dragon assets and catalogs]
    Companion[Optional local Node companion] -->|Bearer snapshot| API
```

Redis is provisioned but unused by the current ingestion implementation; no queue worker is implemented. The diagram omits build-time font downloads and backend catalog requests; see the canonical [technology and setup inventory](project_core_tech.md).

## Representative feature: measurable ranked training

1. **Select and evaluate:** `/dashboard/entrenamiento` loads `/riot/training-evaluation` for the chosen role. The authenticated POST refreshes the linked account's SoloQ rank and evaluates that role. The old weekly-plan routes remain available for compatibility. Sources: [TrainingHub](../frontend/app/components/TrainingHub.tsx), [route](../backend/src/routes/training.ts), [evaluation hook](../frontend/app/lib/useTrainingEvaluation.ts).
2. **Select a match window:** queue 420 games must last at least 900 seconds, not be remakes, and match the selected `teamPosition`. The first cycle uses the latest ten eligible games; reevaluation selects the oldest next ten unused games, with timestamp and match-ID tie-breaking. The search scans at most 500 history IDs; reaching this cap reports `scan_limit`, separately from a confirmed short sample. Source: [trainingEvaluation.ts](../backend/src/analysis/trainingEvaluation.ts).
3. **Measure and set goals:** the 24-metric catalog shares formulas between the offline benchmarks and user samples. Each metric needs eight valid values in the ten-game sample or its value is null and cannot create a goal. Role-specific candidates need at least a 10% unfavorable gap; targets move halfway toward the benchmark. There are at most five goals, one per category; values that round identically are skipped. When rank changes, unmet goals retain their ID, baseline, target and original reference; new goals use the current next-tier reference. Details: [metric catalog and benchmark caveats](../docs/metricas-entrenamiento.md), [catalog JSON](../backend/src/analysis/trainingMetricCatalog.json), [aggregator](../backend/src/analysis/trainingMetricValues.ts).
4. **Save and review a cycle:** `training_evaluations` freezes the benchmark version/hash, match/metric snapshots, goals and review results. A role/window is unique; later cycles link to the prior evaluation, preserving history. Missing current or prior goal values produce `insufficient_data`. The UI shows carried goals against their saved reference and labels new goals against the current next tier. Sources: [schema](../backend/src/db/schema.ts), [migration 0012](../backend/src/db/migrations/0012_serious_queen_noir.sql), [result view](../frontend/app/components/TrainingHub.tsx).
5. **Eligibility:** SoloQ ranks from Iron through Emerald compare to the next tier. Diamond and above receive a notice that professional coaching is a future option; the page offers no bookings or sessions. Support receives no CS goal. Source: [rank rules](../backend/src/analysis/trainingEvaluationCore.ts).

Riot failures return HTTP 503 while the prior evaluation remains available. Top's turret-damage goal explains safe side-lane pressure.

The reference corpus has 50 observations per tier/role cell, but its tier label comes from the seed account and is not a verified rank for every participant. The benchmark data is offline and versioned; it does not include participant identities or raw match payloads.

## Inferences

The backend is best understood as a modular monolith: route adapters and domain modules share one process and database. Synchronous ingestion and sequential plan explanations can extend request latency; Redis provision alone does not remove that coupling. These are architectural interpretations of the source, not load-test results.

## Reading order

Read this overview, then [project_structure.md](project_structure.md) for code navigation, [project_core_tech.md](project_core_tech.md) for storage/dependencies/setup, and [latest_session_work.md](latest_session_work.md) for evidence limits and the next investigation. Existing detailed Spanish references start at [docs/arquitectura.md](../docs/arquitectura.md); reconcile its claims against the cited implementation.
