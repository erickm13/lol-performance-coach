CREATE TABLE IF NOT EXISTS "training_evaluations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"riot_account_id" uuid NOT NULL,
	"role" text NOT NULL,
	"tier" text NOT NULL,
	"target_tier" text NOT NULL,
	"benchmark_version" text NOT NULL,
	"benchmark_hash" text NOT NULL,
	"previous_evaluation_id" uuid,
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
DO $$ BEGIN
 ALTER TABLE "training_evaluations" ADD CONSTRAINT "training_evaluations_riot_account_id_riot_accounts_id_fk" FOREIGN KEY ("riot_account_id") REFERENCES "public"."riot_accounts"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "training_evaluations_account_role_window_uq" ON "training_evaluations" USING btree ("riot_account_id","role","window_key");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "training_evaluations_account_role_created_idx" ON "training_evaluations" USING btree ("riot_account_id","role","created_at");