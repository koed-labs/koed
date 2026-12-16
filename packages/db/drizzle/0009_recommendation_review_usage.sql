CREATE TABLE "recommendation_usage" (
	"owner_user_id" uuid NOT NULL,
	"attempt" text PRIMARY KEY NOT NULL,
	"started" timestamp with time zone DEFAULT now() NOT NULL,
	"tokens" bigint,
	"settled" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "recommendation_usage" ADD CONSTRAINT "recommendation_usage_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "recommendation_usage_window" ON "recommendation_usage" USING btree ("owner_user_id","started");
--> statement-breakpoint
-- Rebuild existing protected postings with the new local review cues.
UPDATE recommendation_observations SET generation=0,posting=null WHERE generation<>0;

--> statement-breakpoint
CREATE UNIQUE INDEX "recommendation_usage_pending" ON "recommendation_usage" USING btree ("owner_user_id") WHERE not "recommendation_usage"."settled";
