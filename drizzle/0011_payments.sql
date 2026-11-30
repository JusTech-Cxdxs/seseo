CREATE TABLE "card_authorizations" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid()::text NOT NULL,
	"business_id" text NOT NULL,
	"contact_id" text NOT NULL,
	"provider" text DEFAULT 'paystack' NOT NULL,
	"authorization" text NOT NULL,
	"signature" text NOT NULL,
	"email" text NOT NULL,
	"last4" text,
	"bank" text,
	"brand" text,
	"exp_month" text,
	"exp_year" text,
	"reusable" boolean DEFAULT false NOT NULL,
	"consent_at" timestamp with time zone,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "collection_settings" (
	"business_id" text PRIMARY KEY NOT NULL,
	"virtual_accounts" boolean DEFAULT false NOT NULL,
	"virtual_account_provider" text DEFAULT 'paystack' NOT NULL,
	"preferred_bank" text DEFAULT 'wema-bank' NOT NULL,
	"auto_debit" boolean DEFAULT true NOT NULL,
	"reminders" boolean DEFAULT true NOT NULL,
	"late_fee_enabled" boolean DEFAULT false NOT NULL,
	"late_fee_bps" integer DEFAULT 0 NOT NULL,
	"late_fee_flat" bigint DEFAULT 0 NOT NULL,
	"late_fee_after_days" integer DEFAULT 3 NOT NULL,
	"customer_reschedule_days" integer DEFAULT 0 NOT NULL,
	"customer_reschedules_per_order" integer DEFAULT 1 NOT NULL,
	"last_run_day" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "credit_ledger" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid()::text NOT NULL,
	"business_id" text NOT NULL,
	"contact_id" text NOT NULL,
	"amount" bigint NOT NULL,
	"currency" text DEFAULT 'NGN' NOT NULL,
	"reason" text NOT NULL,
	"payment_id" text,
	"order_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "instalment_events" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid()::text NOT NULL,
	"business_id" text NOT NULL,
	"order_id" text NOT NULL,
	"idx" integer NOT NULL,
	"due" text NOT NULL,
	"kind" text NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "refunds" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid()::text NOT NULL,
	"business_id" text NOT NULL,
	"payment_id" text NOT NULL,
	"order_id" text,
	"contact_id" text,
	"provider" text NOT NULL,
	"amount" bigint NOT NULL,
	"currency" text DEFAULT 'NGN' NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"provider_ref" text,
	"requested_by" text NOT NULL,
	"raw" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "virtual_accounts" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid()::text NOT NULL,
	"business_id" text NOT NULL,
	"contact_id" text NOT NULL,
	"provider" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"provider_customer" text,
	"provider_ref" text,
	"account_number" text,
	"account_name" text,
	"bank_name" text,
	"failure_reason" text,
	"consent_at" timestamp with time zone NOT NULL,
	"consent_message_id" text,
	"raw" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "card_authorizations" ADD CONSTRAINT "card_authorizations_business_id_businesses_id_fk" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_authorizations" ADD CONSTRAINT "card_authorizations_contact_id_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."contacts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collection_settings" ADD CONSTRAINT "collection_settings_business_id_businesses_id_fk" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD CONSTRAINT "credit_ledger_business_id_businesses_id_fk" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD CONSTRAINT "credit_ledger_contact_id_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."contacts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "instalment_events" ADD CONSTRAINT "instalment_events_business_id_businesses_id_fk" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "instalment_events" ADD CONSTRAINT "instalment_events_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_business_id_businesses_id_fk" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_payment_id_payments_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "virtual_accounts" ADD CONSTRAINT "virtual_accounts_business_id_businesses_id_fk" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "virtual_accounts" ADD CONSTRAINT "virtual_accounts_contact_id_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."contacts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "card_auth_uq" ON "card_authorizations" USING btree ("business_id","contact_id","signature");--> statement-breakpoint
CREATE INDEX "credit_ledger_contact_idx" ON "credit_ledger" USING btree ("contact_id");--> statement-breakpoint
CREATE UNIQUE INDEX "credit_ledger_payment_uq" ON "credit_ledger" USING btree ("payment_id","reason");--> statement-breakpoint
CREATE UNIQUE INDEX "instalment_events_uq" ON "instalment_events" USING btree ("order_id","idx","due","kind");--> statement-breakpoint
CREATE INDEX "instalment_events_business_idx" ON "instalment_events" USING btree ("business_id","created_at");--> statement-breakpoint
CREATE INDEX "refunds_payment_idx" ON "refunds" USING btree ("payment_id");--> statement-breakpoint
CREATE INDEX "refunds_business_idx" ON "refunds" USING btree ("business_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "virtual_accounts_contact_uq" ON "virtual_accounts" USING btree ("business_id","contact_id","provider");--> statement-breakpoint
CREATE INDEX "virtual_accounts_number_idx" ON "virtual_accounts" USING btree ("provider","account_number");--> statement-breakpoint
CREATE INDEX "virtual_accounts_customer_idx" ON "virtual_accounts" USING btree ("provider","provider_customer");