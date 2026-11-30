CREATE TABLE "linkedin_cursors" (
	"channel_id" text NOT NULL,
	"key" text NOT NULL,
	"cursor" text DEFAULT '' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "linkedin_cursors_channel_id_key_pk" PRIMARY KEY("channel_id","key")
);
--> statement-breakpoint
CREATE TABLE "linkedin_pending" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid()::text NOT NULL,
	"business_id" text NOT NULL,
	"user_id" text NOT NULL,
	"secrets" text NOT NULL,
	"orgs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "linkedin_stats" (
	"business_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"day" date NOT NULL,
	"post_urn" text DEFAULT '' NOT NULL,
	"followers" integer,
	"impressions" integer DEFAULT 0 NOT NULL,
	"unique_impressions" integer DEFAULT 0 NOT NULL,
	"clicks" integer DEFAULT 0 NOT NULL,
	"likes" integer DEFAULT 0 NOT NULL,
	"comments" integer DEFAULT 0 NOT NULL,
	"shares" integer DEFAULT 0 NOT NULL,
	"engagement" text DEFAULT '0' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "linkedin_stats_channel_id_day_post_urn_pk" PRIMARY KEY("channel_id","day","post_urn")
);
--> statement-breakpoint
ALTER TABLE "linkedin_cursors" ADD CONSTRAINT "linkedin_cursors_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "linkedin_pending" ADD CONSTRAINT "linkedin_pending_business_id_businesses_id_fk" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "linkedin_stats" ADD CONSTRAINT "linkedin_stats_business_id_businesses_id_fk" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "linkedin_stats" ADD CONSTRAINT "linkedin_stats_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "linkedin_stats_business_idx" ON "linkedin_stats" USING btree ("business_id","day");