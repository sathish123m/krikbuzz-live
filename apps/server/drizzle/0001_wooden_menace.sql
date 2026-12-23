CREATE TABLE "over_settlements" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"match_id" varchar(64) NOT NULL,
	"cycle" integer NOT NULL,
	"innings" integer NOT NULL,
	"over" integer NOT NULL,
	"runs" integer NOT NULL,
	"bucket" "prediction_bucket" NOT NULL,
	"settled_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "over_settlements_match_cycle_innings_over_unique" UNIQUE("match_id","cycle","innings","over"),
	CONSTRAINT "over_settlements_cycle_positive" CHECK ("over_settlements"."cycle" > 0),
	CONSTRAINT "over_settlements_innings_positive" CHECK ("over_settlements"."innings" > 0),
	CONSTRAINT "over_settlements_over_non_negative" CHECK ("over_settlements"."over" >= 0),
	CONSTRAINT "over_settlements_runs_non_negative" CHECK ("over_settlements"."runs" >= 0)
);
--> statement-breakpoint
ALTER TABLE "over_settlements" ADD CONSTRAINT "over_settlements_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE cascade ON UPDATE no action;