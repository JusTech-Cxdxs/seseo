CREATE TABLE "ad_audiences" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid()::text NOT NULL,
	"business_id" text NOT NULL,
	"kind" text NOT NULL,
	"source_key" text NOT NULL,
	"segment_id" text,
	"name" text NOT NULL,
	"external_id" text,
	"ratio" integer,
	"uploaded" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'ready' NOT NULL,
	"last_error" text,
	"synced_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ad_insights" (
	"business_id" text NOT NULL,
	"campaign_id" text NOT NULL,
	"ad_id" text DEFAULT '' NOT NULL,
	"day" date NOT NULL,
	"spend" bigint DEFAULT 0 NOT NULL,
	"impressions" integer DEFAULT 0 NOT NULL,
	"reach" integer DEFAULT 0 NOT NULL,
	"clicks" integer DEFAULT 0 NOT NULL,
	"ctr_bp" integer DEFAULT 0 NOT NULL,
	"cpm" bigint DEFAULT 0 NOT NULL,
	"conversations" integer DEFAULT 0 NOT NULL,
	"currency" text DEFAULT 'NGN' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ad_insights_campaign_id_ad_id_day_pk" PRIMARY KEY("campaign_id","ad_id","day")
);
--> statement-breakpoint
CREATE TABLE "ad_variants" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid()::text NOT NULL,
	"business_id" text NOT NULL,
	"campaign_id" text NOT NULL,
	"label" text DEFAULT 'A' NOT NULL,
	"headline" text NOT NULL,
	"primary_text" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"cta" text DEFAULT 'WHATSAPP_MESSAGE' NOT NULL,
	"language" text DEFAULT 'en' NOT NULL,
	"media_url" text,
	"media_type" text DEFAULT 'image' NOT NULL,
	"origin" text DEFAULT 'ai' NOT NULL,
	"external_creative_id" text,
	"external_ad_id" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ad_campaigns" ADD COLUMN "config" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "ad_campaigns" ADD COLUMN "approved_budget" bigint;--> statement-breakpoint
ALTER TABLE "ad_campaigns" ADD COLUMN "last_error" text;--> statement-breakpoint
ALTER TABLE "ad_campaigns" ADD COLUMN "synced_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "businesses" ADD COLUMN "ad_spend_cap" bigint;--> statement-breakpoint
ALTER TABLE "ad_audiences" ADD CONSTRAINT "ad_audiences_business_id_businesses_id_fk" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ad_insights" ADD CONSTRAINT "ad_insights_business_id_businesses_id_fk" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ad_insights" ADD CONSTRAINT "ad_insights_campaign_id_ad_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."ad_campaigns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ad_variants" ADD CONSTRAINT "ad_variants_business_id_businesses_id_fk" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ad_variants" ADD CONSTRAINT "ad_variants_campaign_id_ad_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."ad_campaigns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ad_audiences_source_uq" ON "ad_audiences" USING btree ("business_id","source_key");--> statement-breakpoint
CREATE INDEX "ad_insights_business_day_idx" ON "ad_insights" USING btree ("business_id","day");--> statement-breakpoint
CREATE INDEX "ad_variants_campaign_idx" ON "ad_variants" USING btree ("campaign_id");--> statement-breakpoint
CREATE INDEX "ad_variants_ad_idx" ON "ad_variants" USING btree ("business_id","external_ad_id");