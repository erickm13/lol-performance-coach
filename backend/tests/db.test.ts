import "./test_setup.ts";
import { assertEquals } from "jsr:@std/assert@^1.0.0";
import postgres from "npm:postgres@^3.4.4";
import { runMigrations } from "../src/db/migrate.ts";

Deno.test("runMigrations crea las 18 tablas del modelo entidad-relación", async () => {
  await runMigrations();

  const connectionString = Deno.env.get("DATABASE_URL")!;
  const sql = postgres(connectionString);
  const rows = await sql<{ table_name: string }[]>`
    select table_name from information_schema.tables
    where table_schema = 'public'
    order by table_name
  `;
  const tableNames = rows.map((row) => row.table_name);

  assertEquals(tableNames, [
    "auth_tokens",
    "ingestion_jobs",
    "live_draft_connections",
    "match_history_cursors",
    "match_metrics",
    "match_participants",
    "match_teammates",
    "matches",
    "plan_progress",
    "player_profiles",
    "riot_accounts",
    "training_evaluations",
    "training_plan_items",
    "training_plans",
    "training_replay_evaluations",
    "training_replays",
    "users",
    "weaknesses",
  ]);

  await sql.end();
});
