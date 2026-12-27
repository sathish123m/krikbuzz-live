CREATE TYPE "public"."match_source" AS ENUM('club', 'provider');--> statement-breakpoint
ALTER TABLE "balls" ADD COLUMN "provider_ball_id" integer;--> statement-breakpoint
ALTER TABLE "matches" ADD COLUMN "source" "match_source" DEFAULT 'club' NOT NULL;--> statement-breakpoint
ALTER TABLE "matches" ADD COLUMN "competition" varchar(120) DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "matches" ADD COLUMN "status_label" varchar(80) DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "balls" ADD CONSTRAINT "balls_match_provider_ball_unique" UNIQUE("match_id","provider_ball_id");