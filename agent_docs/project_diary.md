# Project Diary

## 2026-12-13 — history and replay boundaries

- More stored-history pages and more imported Riot games are separate requirements: increasing the GET limit cannot reveal matches that sync never saved.
- Historical replay must expose successive blocks explicitly. Passing thirty old matches to normal evaluation would select the newest ten and would not create twenty future matches for reevaluation; never forge source dates or rewrite real evaluation history to simulate progress.
- The final approved replay source is a different player, jeangelos#LAN, Top, with Flex matches compared against Solo/Duo benchmarks for demonstration only. Keep owner and source identities distinct; preserve queue 440 and original dates, show this provenance, and retain VenikH's normal account/history. A missing owner primary role must not block an explicitly selected external source role. No simulated rank is authorized.

## 2026-12-13 — approved measurable training rules

- The user approved damage/min goals for Mid, Bot and Jungle and turret damage/min for Top despite champion-type differences; champion classification is explicitly deferred. Healing, shielding, CC and objective counters remain informative.
- Evaluate ten Ranked Solo/Duo matches of the selected role, not a mixed-role window. Use whole-game deaths normalized by total exposure to 30 minutes and display the unnormalized deaths/game alongside it.
- Diamond, Master, Grandmaster and Challenger are outside automated Training for this version; direct them to an honest notice about the future professional-coaching feature, without presenting that feature as already available.
- Keep evaluation snapshots and goals separate from the legacy calendar-week plans. Numeric targets and their benchmark version are fixed evidence for the next ten-match review; do not silently rewrite them when the profile, rank or reference data changes.
- Prefer one goal per focus: vision score and wards cleared can explain the same vision gap, while CS and gold income overlap. Missing or undefined measurements remain unavailable rather than becoming zero.
- Derive the latest evaluation from its prior-cycle chain when timestamps tie; random UUID ordering cannot establish chronology. Treat cached Match-V5 data as usable only when its match identity and requested participant agree, and give test fixtures globally unique match IDs to avoid order-dependent cross-account cache collisions.
- Exercise a new DTO once through browser, authenticated routes and a disposable database; fixture-only UI tests can miss real metadata labels such as `combat`. Localize rank/category display without mutating API enums, and label a carried goal's original reference explicitly after a promotion.
- Use verifier-owned disposable services for an integrated journey. If a shared test service stops, recover an isolated fixture instead of directing verification toward the application database.

## 2026-12-13 — ranked reference sampling decisions

- For this first collection, the user explicitly accepts labeling all match participants with the League-V4 seed account's tier. Preserve the seed account, division and collection provenance; these labels do not verify each participant's actual or historical rank.
- A tier/role sample counts participant appearances in matches. Fifty observations can include both opposing players in one match; do not describe 1,500 observations as 1,500 distinct matches.
- Keep collection artifacts and resumable raw-response caches separate from application ingestion and training logic. Downloading the reference data does not implement measurable goals or change the application's existing role references.
- Do not equate HTTP 403 with an expired Riot key. Here Cloudflare rejected Python urllib's browser signature while Node fetch accepted the same key and endpoint. Inspect a sanitized error message and compare the original successful transport before asking the user to rotate credentials; preserve rate limiting and secret handling when adapting the client.
- Checkpoint seed discovery once per cached League page, with idempotent cache-based replay after interruption. Rewriting the full growing record snapshot for every seed creates avoidable disk work; keep atomic per-match checkpoints for collected observations.
- Audit unique-match counts from the union of record match IDs, separately from tier buckets and downloaded cache files. Final collection evidence distinguishes 1,500 observations, 152 accepted matches and 165 downloaded details; an initial audit-report counter error was corrected before acceptance.

## 2026-10-30 — model comparison visualization

- Compare saved experiment outputs without calling providers again or overwriting user results. Separate runtime location/provider from model identity; do not label a cloud-hosted model as a frontier model solely because it runs in the cloud.
- Preserve missing measurements as unavailable, and distinguish a failed Gemini request from a successful evaluation. Small observational samples do not establish universal model quality or cost rankings.
- Ollama JSON's request time includes about 18.13 seconds of model loading, unlike its CSV run; do not attribute their latency difference to format. Compare input-token reductions within each tokenizer and keep numerical correctness separate from coaching quality.
- Validate the exact runner prompt-plus-data hash before rebuilding a visual snapshot. Pairwise matching run hashes alone cannot establish that an edited prompt still describes old results.

## 2026-10-30 — public presentation decisions

- The official product name is Diff. The user selected logo option 04 for the presentation materials; the logo concepts are under `output/branding/diff/v1/`.
- Formal presentation metadata supplied by the user: Universidad Galileo, Ingeniería en Sistemas, Seminario Profesional 2, docente Axel Benavides. Leave team members and submission date blank for editing.
- Public claims must distinguish the implemented prototype from proposed role-isolated ten-match evaluations and Bedrock migration. Rules select weekly plan items; LLMs explain them, while map review uses LLM event assessments.
- Historical framing must use sourced examples rather than an invented ancient coaching chronology. Competitor comparisons must distinguish documented features from features not verified in the consulted sources.
- Preserve readable type rather than compressing a comprehensive glossary to an arbitrary page count. The public kit uses 10.5 pt glossary text; its PDF preview is independently laid out and must not be represented as a certified rendering of Word pagination.
- The user authorized integrating logo option 04 into the application and using another gallery variant where needed. The source PNGs have opaque backgrounds and large canvas margins: preserve the originals and fit their visible artwork deliberately rather than shrinking the whole padded canvas into a navigation bar.
- Branding changes must be checked with the mobile dashboard menu open: taller artwork can move navigation beneath the fixed coach launcher. Use the compact option 06 in narrow dashboard headers; show the Sidebar navigation without a duplicate TopBar link group while that mobile menu is open.

## 2026-10-16 — onboarding lessons

- Use source/schema as authority where narrative docs disagree: Riot uses direct fetch; ingestion stores the linked participant plus teammate records; weakness evidence contains participant UUIDs. The technology map and feature trace cite the authoritative symbols.
- Verify backend commands against disposable PostgreSQL. Test setup applies migrations and tests write fixtures; run schema generation in a temporary copy when code changes are outside scope.
- Distinguish automated integration coverage from real service delivery. Passing mocked provider tests, registration, or a health endpoint does not establish live Riot/LLM/email/client behavior.
