CREATE TABLE "rate_limit_attempts" (
	"bucket" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "rate_limit_bucket_expiry_idx" ON "rate_limit_attempts" USING btree ("bucket","expires_at");--> statement-breakpoint
CREATE INDEX "rate_limit_expiry_idx" ON "rate_limit_attempts" USING btree ("expires_at");