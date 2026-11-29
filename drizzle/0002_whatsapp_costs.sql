CREATE TABLE "messaging_costs" (
	"business_id" text NOT NULL,
	"month" text NOT NULL,
	"channel_kind" text DEFAULT 'whatsapp' NOT NULL,
	"category" text NOT NULL,
	"messages" integer DEFAULT 0 NOT NULL,
	"billable" integer DEFAULT 0 NOT NULL,
	"cost_micros" bigint DEFAULT 0 NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	CONSTRAINT "messaging_costs_business_id_month_channel_kind_category_pk" PRIMARY KEY("business_id","month","channel_kind","category")
);
--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "pricing" jsonb;--> statement-breakpoint
ALTER TABLE "messaging_costs" ADD CONSTRAINT "messaging_costs_business_id_businesses_id_fk" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE cascade ON UPDATE no action;