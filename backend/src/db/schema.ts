import {
  pgTable,
  uuid,
  text,
  timestamp,
  date,
  integer,
  boolean,
  real,
  jsonb,
  uniqueIndex,
  index,
} from "drizzle-orm/pg-core";

export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  emailVerified: boolean("email_verified").notNull().default(false),
  // When the user acknowledged Riot's legal notice; null shows it once.
  legalNoticeAcceptedAt: timestamp("legal_notice_accepted_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const playerProfiles = pgTable("player_profiles", {
  userId: uuid("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  primaryRole: text("primary_role"), secondaryRole: text("secondary_role"),
  champions: jsonb("champions").$type<string[]>().notNull().default([]),
  experience: text("experience"),
  improvementAreas: jsonb("improvement_areas").$type<string[]>().notNull().default([]),
  targetRoles: jsonb("target_roles").$type<string[]>().notNull().default([]),
  weeklyMinutes: integer("weekly_minutes"),
  universityName: text("university_name"), universityKey: text("university_key"),
  rankingVisible: boolean("ranking_visible").notNull().default(false),
  onboardingCompleted: boolean("onboarding_completed").notNull().default(false),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const riotAccounts = pgTable("riot_accounts", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id),
  puuid: text("puuid").notNull().unique(),
  summonerName: text("summoner_name").notNull(),
  tagLine: text("tag_line").notNull(),
  region: text("region").notNull(),
  primaryRole: text("primary_role"),
  analysisVersion: text("analysis_version").notNull().default("legacy"),
  rankUpdatedAt: timestamp("rank_updated_at", { withTimezone: true }),
  profileIconId: integer("profile_icon_id"),
  summonerLevel: integer("summoner_level"),
  soloTier: text("solo_tier"),
  soloRank: text("solo_rank"),
  soloLp: integer("solo_lp"),
  soloWins: integer("solo_wins"),
  soloLosses: integer("solo_losses"),
  linkedAt: timestamp("linked_at", { withTimezone: true }).notNull().defaultNow(),
});

export const ingestionJobs = pgTable("ingestion_jobs", {
  id: uuid("id").primaryKey().defaultRandom(),
  riotAccountId: uuid("riot_account_id").notNull().references(() => riotAccounts.id),
  status: text("status").notNull().default("pending"),
  matchesRequested: integer("matches_requested").notNull(),
  matchesIngested: integer("matches_ingested").notNull().default(0),
  startedAt: timestamp("started_at", { withTimezone: true }),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  error: text("error"),
});

export const matches = pgTable("matches", {
  id: uuid("id").primaryKey().defaultRandom(),
  riotMatchId: text("riot_match_id").notNull().unique(),
  patchVersion: text("patch_version"),
  queueId: integer("queue_id"),
  gameCreation: timestamp("game_creation", { withTimezone: true }).notNull(),
  gameDurationSeconds: integer("game_duration_seconds").notNull(),
  rawDetail: jsonb("raw_detail"),
  rawTimeline: jsonb("raw_timeline"),
});

export const matchParticipants = pgTable("match_participants", {
  id: uuid("id").primaryKey().defaultRandom(),
  matchId: uuid("match_id").notNull().references(() => matches.id),
  riotAccountId: uuid("riot_account_id").references(() => riotAccounts.id),
  puuid: text("puuid").notNull(),
  champion: text("champion").notNull(),
  role: text("role"),
  teamId: integer("team_id").notNull(),
  win: boolean("win").notNull(),
  kills: integer("kills").notNull(),
  deaths: integer("deaths").notNull(),
  assists: integer("assists").notNull(),
  csTotal: integer("cs_total").notNull(),
  visionScore: integer("vision_score").notNull(),
  goldTotal: integer("gold_total").notNull(),
  damageTotal: integer("damage_total").notNull(),
  rawStats: jsonb("raw_stats"),
});

export const matchTeammates = pgTable("match_teammates", {
  id: uuid("id").primaryKey().defaultRandom(),
  matchParticipantId: uuid("match_participant_id")
    .notNull()
    .references(() => matchParticipants.id),
  puuid: text("puuid").notNull(),
  summonerName: text("summoner_name").notNull(),
  profileIconId: integer("profile_icon_id"),
  win: boolean("win").notNull(),
});

export const matchMetrics = pgTable("match_metrics", {
  id: uuid("id").primaryKey().defaultRandom(),
  matchParticipantId: uuid("match_participant_id")
    .notNull()
    .unique()
    .references(() => matchParticipants.id),
  csPerMin: real("cs_per_min").notNull(),
  kda: real("kda").notNull(),
  visionScorePerMin: real("vision_score_per_min").notNull(),
  deathsBefore10: integer("deaths_before_10"),
  goldPerMin: real("gold_per_min").notNull(),
  damagePerMin: real("damage_per_min").notNull(),
  killParticipation: real("kill_participation").notNull(),
  extra: jsonb("extra"),
});

export const weaknesses = pgTable("weaknesses", {
  id: uuid("id").primaryKey().defaultRandom(),
  riotAccountId: uuid("riot_account_id").notNull().references(() => riotAccounts.id),
  category: text("category").notNull(),
  description: text("description").notNull(),
  severity: text("severity").notNull(),
  evidence: jsonb("evidence").notNull(),
  detectedAt: timestamp("detected_at", { withTimezone: true }).notNull().defaultNow(),
});

export const trainingPlans = pgTable("training_plans", {
  id: uuid("id").primaryKey().defaultRandom(),
  riotAccountId: uuid("riot_account_id").notNull().references(() => riotAccounts.id),
  weekStart: date("week_start").notNull(),
  weekEnd: date("week_end").notNull(),
  status: text("status").notNull().default("active"),
  generatedBy: text("generated_by").notNull(),
});

export const trainingPlanItems = pgTable("training_plan_items", {
  id: uuid("id").primaryKey().defaultRandom(),
  trainingPlanId: uuid("training_plan_id").notNull().references(() => trainingPlans.id),
  // Orden de presentación dentro del plan (0-indexado). Sin esto no hay forma
  // de garantizar que cada `drill` quede junto a su `focus_area` ni de
  // conservar la prioridad por severidad: la PK es un UUID aleatorio y Postgres
  // puede devolver las filas en cualquier orden. El default 0 existe solo para
  // que la migración aplique sobre filas preexistentes; todo insert nuevo setea
  // el valor explícitamente.
  position: integer("position").notNull().default(0),
  type: text("type").notNull(),
  title: text("title").notNull(),
  description: text("description").notNull(),
  llmExplanation: text("llm_explanation"),
  evidenceMetricRefs: jsonb("evidence_metric_refs"),
});

export const planProgress = pgTable("plan_progress", {
  id: uuid("id").primaryKey().defaultRandom(),
  trainingPlanItemId: uuid("training_plan_item_id")
    .notNull()
    .references(() => trainingPlanItems.id),
  completedAt: timestamp("completed_at", { withTimezone: true }).notNull().defaultNow(),
  selfRating: integer("self_rating"),
  note: text("note"),
});

export const authTokens = pgTable("auth_tokens", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id),
  type: text("type").notNull(),
  token: text("token").notNull().unique(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// One revocable, expiring connection per platform account; no LCU secrets.
export const liveDraftConnections = pgTable("live_draft_connections", {
  userId: uuid("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull().unique(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true }),
  snapshot: jsonb("snapshot"),
});

/**
 * Immutable snapshots for the measurable, ranked training cycle. Each
 * account/role/window has at most one evaluation; later cycles point to the
 * prior row and never rewrite its benchmark or goals.
 */
export const trainingEvaluations = pgTable("training_evaluations", {
  id: uuid("id").primaryKey().defaultRandom(),
  riotAccountId: uuid("riot_account_id").notNull().references(
    () => riotAccounts.id,
    { onDelete: "cascade" },
  ),
  role: text("role").notNull(),
  tier: text("tier").notNull(),
  targetTier: text("target_tier").notNull(),
  benchmarkVersion: text("benchmark_version").notNull(),
  benchmarkHash: text("benchmark_hash").notNull(),
  previousEvaluationId: uuid("previous_evaluation_id"),
  windowKey: text("window_key").notNull(),
  windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
  windowEnd: timestamp("window_end", { withTimezone: true }).notNull(),
  matchIds: jsonb("match_ids").$type<string[]>().notNull(),
  matchesSnapshot: jsonb("matches_snapshot").$type<Record<string, unknown>[]>()
    .notNull(),
  metricsSnapshot: jsonb("metrics_snapshot").$type<Record<string, unknown>>()
    .notNull(),
  goalsSnapshot: jsonb("goals_snapshot").$type<Record<string, unknown>[]>()
    .notNull(),
  reviewSnapshot: jsonb("review_snapshot").$type<Record<string, unknown>[]>()
    .notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull()
    .defaultNow(),
}, (table) => [
  uniqueIndex("training_evaluations_account_role_window_uq").on(
    table.riotAccountId,
    table.role,
    table.windowKey,
  ),
  index("training_evaluations_account_role_created_idx").on(
    table.riotAccountId,
    table.role,
    table.createdAt,
  ),
]);

/** Riot Match-V5 offset cursor used only by explicit history backfill requests. */
export const matchHistoryCursors = pgTable("match_history_cursors", {
  riotAccountId: uuid("riot_account_id").primaryKey().references(
    () => riotAccounts.id,
    { onDelete: "cascade" },
  ),
  nextStart: integer("next_start").notNull().default(0),
  exhausted: boolean("exhausted").notNull().default(false),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull()
    .defaultNow(),
});

/** Isolated dataset for a user-approved historical replay; never joined to normal training. */
export const trainingReplays = pgTable("training_replays", {
  id: uuid("id").primaryKey().defaultRandom(),
  riotAccountId: uuid("riot_account_id").notNull().references(
    () => riotAccounts.id,
    { onDelete: "cascade" },
  ),
  role: text("role").notNull(),
  roleSource: text("role_source").notNull(),
  sourceName: text("source_name").notNull(),
  sourcePuuid: text("source_puuid").notNull(),
  sourceQueueId: integer("source_queue_id").notNull(),
  referenceQueueId: integer("reference_queue_id").notNull().default(420),
  treatAsSoloQ: boolean("treat_as_solo_q").notNull().default(false),
  sourceTier: text("source_tier"),
  evaluationTier: text("evaluation_tier").notNull(),
  targetTier: text("target_tier").notNull(),
  benchmarkVersion: text("benchmark_version").notNull(),
  benchmarkHash: text("benchmark_hash").notNull(),
  sourceHash: text("source_hash"),
  status: text("status").notNull().default("collecting"),
  matchesSnapshot: jsonb("matches_snapshot")
    .$type<Record<string, unknown>[]>().notNull().default([]),
  scanned: integer("scanned").notNull().default(0),
  nextStart: integer("next_start").notNull().default(0),
  exhausted: boolean("exhausted").notNull().default(false),
  rejected: jsonb("rejected").$type<Record<string, number>>()
    .notNull().default({}),
  message: text("message"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull()
    .defaultNow(),
}, (table) => [
  index("training_replays_account_role_created_idx").on(
    table.riotAccountId,
    table.role,
    table.createdAt,
  ),
]);

/** Three immutable windows owned by a historical replay session. */
export const trainingReplayEvaluations = pgTable(
  "training_replay_evaluations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    replayId: uuid("replay_id").notNull().references(
      () => trainingReplays.id,
      { onDelete: "cascade" },
    ),
    blockNumber: integer("block_number").notNull(),
    tier: text("tier").notNull(),
    targetTier: text("target_tier").notNull(),
    benchmarkVersion: text("benchmark_version").notNull(),
    benchmarkHash: text("benchmark_hash").notNull(),
    windowKey: text("window_key").notNull(),
    windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
    windowEnd: timestamp("window_end", { withTimezone: true }).notNull(),
    matchIds: jsonb("match_ids").$type<string[]>().notNull(),
    matchesSnapshot: jsonb("matches_snapshot")
      .$type<Record<string, unknown>[]>().notNull(),
    metricsSnapshot: jsonb("metrics_snapshot")
      .$type<Record<string, unknown>>().notNull(),
    goalsSnapshot: jsonb("goals_snapshot")
      .$type<Record<string, unknown>[]>().notNull(),
    reviewSnapshot: jsonb("review_snapshot")
      .$type<Record<string, unknown>[]>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("training_replay_evaluations_replay_block_uq").on(
      table.replayId,
      table.blockNumber,
    ),
    index("training_replay_evaluations_replay_created_idx").on(
      table.replayId,
      table.createdAt,
    ),
  ],
);
