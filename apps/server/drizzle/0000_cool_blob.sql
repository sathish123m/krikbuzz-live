CREATE TYPE "public"."match_status" AS ENUM('upcoming', 'live', 'completed');--> statement-breakpoint
CREATE TYPE "public"."prediction_bucket" AS ENUM('0-5', '6-10', '11+');--> statement-breakpoint
CREATE TYPE "public"."user_role" AS ENUM('fan', 'admin');--> statement-breakpoint
CREATE TABLE "balls" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"match_id" varchar(64) NOT NULL,
	"seq" integer NOT NULL,
	"cycle" integer DEFAULT 1 NOT NULL,
	"innings" integer NOT NULL,
	"over" integer NOT NULL,
	"ball_in_over" integer NOT NULL,
	"batter" varchar(80) NOT NULL,
	"bowler" varchar(80) NOT NULL,
	"runs_off_bat" integer DEFAULT 0 NOT NULL,
	"extra_runs" integer DEFAULT 0 NOT NULL,
	"is_legal" boolean DEFAULT true NOT NULL,
	"is_wicket" boolean DEFAULT false NOT NULL,
	"dismissed_batter" varchar(80),
	"dismissal_type" varchar(32),
	"commentary" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "balls_match_id_seq_unique" UNIQUE("match_id","seq"),
	CONSTRAINT "balls_seq_positive" CHECK ("balls"."seq" > 0),
	CONSTRAINT "balls_cycle_positive" CHECK ("balls"."cycle" > 0),
	CONSTRAINT "balls_innings_positive" CHECK ("balls"."innings" > 0),
	CONSTRAINT "balls_over_non_negative" CHECK ("balls"."over" >= 0),
	CONSTRAINT "balls_ball_in_over_positive" CHECK ("balls"."ball_in_over" >= 1),
	CONSTRAINT "balls_runs_off_bat_non_negative" CHECK ("balls"."runs_off_bat" >= 0),
	CONSTRAINT "balls_extra_runs_non_negative" CHECK ("balls"."extra_runs" >= 0)
);
--> statement-breakpoint
CREATE TABLE "chat_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"match_id" varchar(64) NOT NULL,
	"user_id" uuid NOT NULL,
	"text" varchar(500) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "matches" (
	"id" varchar(64) PRIMARY KEY NOT NULL,
	"title" varchar(120) NOT NULL,
	"venue" varchar(120) NOT NULL,
	"home_team" varchar(80) NOT NULL,
	"away_team" varchar(80) NOT NULL,
	"overs_per_innings" integer DEFAULT 20 NOT NULL,
	"status" "match_status" DEFAULT 'upcoming' NOT NULL,
	"current_innings" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "matches_overs_per_innings_positive" CHECK ("matches"."overs_per_innings" > 0)
);
--> statement-breakpoint
CREATE TABLE "predictions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"match_id" varchar(64) NOT NULL,
	"cycle" integer DEFAULT 1 NOT NULL,
	"innings" integer NOT NULL,
	"over" integer NOT NULL,
	"bucket" "prediction_bucket" NOT NULL,
	"points" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "predictions_user_match_cycle_innings_over_unique" UNIQUE("user_id","match_id","cycle","innings","over"),
	CONSTRAINT "predictions_cycle_positive" CHECK ("predictions"."cycle" > 0),
	CONSTRAINT "predictions_innings_positive" CHECK ("predictions"."innings" > 0),
	CONSTRAINT "predictions_over_non_negative" CHECK ("predictions"."over" >= 0)
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" varchar(255) NOT NULL,
	"password_hash" text NOT NULL,
	"name" varchar(80) NOT NULL,
	"role" "user_role" DEFAULT 'fan' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_email_unique" UNIQUE("email")
);
--> statement-breakpoint
ALTER TABLE "balls" ADD CONSTRAINT "balls_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "predictions" ADD CONSTRAINT "predictions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "predictions" ADD CONSTRAINT "predictions_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "balls_match_cycle_innings_over_idx" ON "balls" USING btree ("match_id","cycle","innings","over");--> statement-breakpoint
CREATE INDEX "balls_match_cycle_innings_batter_idx" ON "balls" USING btree ("match_id","cycle","innings","batter");--> statement-breakpoint
CREATE INDEX "chat_messages_match_created_at_idx" ON "chat_messages" USING btree ("match_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "predictions_match_cycle_innings_over_idx" ON "predictions" USING btree ("match_id","cycle","innings","over");