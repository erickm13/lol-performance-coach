CREATE TABLE IF NOT EXISTS "match_history_cursors" (
	"riot_account_id" uuid PRIMARY KEY NOT NULL,
	"next_start" integer DEFAULT 0 NOT NULL,
	"exhausted" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "training_replay_evaluations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"replay_id" uuid NOT NULL,
	"block_number" integer NOT NULL,
	"tier" text NOT NULL,
	"target_tier" text NOT NULL,
	"benchmark_version" text NOT NULL,
	"benchmark_hash" text NOT NULL,
	"window_key" text NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"window_end" timestamp with time zone NOT NULL,
	"match_ids" jsonb NOT NULL,
	"matches_snapshot" jsonb NOT NULL,
	"metrics_snapshot" jsonb NOT NULL,
	"goals_snapshot" jsonb NOT NULL,
	"review_snapshot" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "training_replays" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"riot_account_id" uuid NOT NULL,
	"role" text NOT NULL,
	"role_source" text NOT NULL,
	"source_name" text NOT NULL,
	"source_puuid" text NOT NULL,
	"source_queue_id" integer NOT NULL,
	"reference_queue_id" integer DEFAULT 420 NOT NULL,
	"treat_as_solo_q" boolean DEFAULT false NOT NULL,
	"source_tier" text,
	"evaluation_tier" text NOT NULL,
	"target_tier" text NOT NULL,
	"benchmark_version" text NOT NULL,
	"benchmark_hash" text NOT NULL,
	"source_hash" text,
	"status" text DEFAULT 'collecting' NOT NULL,
	"matches_snapshot" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"scanned" integer DEFAULT 0 NOT NULL,
	"next_start" integer DEFAULT 0 NOT NULL,
	"exhausted" boolean DEFAULT false NOT NULL,
	"rejected" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"message" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "match_history_cursors" ADD CONSTRAINT "match_history_cursors_riot_account_id_riot_accounts_id_fk" FOREIGN KEY ("riot_account_id") REFERENCES "public"."riot_accounts"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "training_replay_evaluations" ADD CONSTRAINT "training_replay_evaluations_replay_id_training_replays_id_fk" FOREIGN KEY ("replay_id") REFERENCES "public"."training_replays"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "training_replays" ADD CONSTRAINT "training_replays_riot_account_id_riot_accounts_id_fk" FOREIGN KEY ("riot_account_id") REFERENCES "public"."riot_accounts"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "training_replay_evaluations_replay_block_uq" ON "training_replay_evaluations" USING btree ("replay_id","block_number");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "training_replay_evaluations_replay_created_idx" ON "training_replay_evaluations" USING btree ("replay_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "training_replays_account_role_created_idx" ON "training_replays" USING btree ("riot_account_id","role","created_at");