CREATE SEQUENCE "public"."platform_invoice_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1001 CACHE 1;--> statement-breakpoint
CREATE TABLE "account_billing" (
	"account_id" text PRIMARY KEY NOT NULL,
	"plan" text DEFAULT 'trial' NOT NULL,
	"status" text DEFAULT 'trialing' NOT NULL,
	"trial_ends_at" timestamp with time zone,
	"pilot_ends_at" timestamp with time zone,
	"current_period_start" timestamp with time zone,
	"current_period_end" timestamp with time zone,
	"grace_ends_at" timestamp with time zone,
	"pending_plan" text,
	"cancel_at_period_end" boolean DEFAULT false NOT NULL,
	"billing_email" text,
	"paystack_customer" text,
	"paystack_subscription" text,
	"paystack_email_token" text,
	"authorization" text DEFAULT '' NOT NULL,
	"card_brand" text,
	"card_last4" text,
	"card_exp" text,
	"auto_charge" boolean DEFAULT true NOT NULL,
	"notices" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "licences" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid()::text NOT NULL,
	"account_id" text NOT NULL,
	"mode" text NOT NULL,
	"amount" bigint NOT NULL,
	"deposit_percent" integer DEFAULT 100 NOT NULL,
	"months" integer DEFAULT 0 NOT NULL,
	"schedule" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"paid_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "partner_assets" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid()::text NOT NULL,
	"partner_id" text NOT NULL,
	"kind" text NOT NULL,
	"content_type" text NOT NULL,
	"bytes" "bytea" NOT NULL,
	"size" integer NOT NULL,
	"sha256" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "partner_commissions" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid()::text NOT NULL,
	"partner_id" text NOT NULL,
	"account_id" text NOT NULL,
	"invoice_id" text NOT NULL,
	"base" bigint NOT NULL,
	"percent" integer NOT NULL,
	"commission" bigint NOT NULL,
	"capped" boolean DEFAULT false NOT NULL,
	"markup" bigint DEFAULT 0 NOT NULL,
	"amount" bigint NOT NULL,
	"month" text NOT NULL,
	"status" text DEFAULT 'earned' NOT NULL,
	"payout_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "partner_payouts" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid()::text NOT NULL,
	"partner_id" text NOT NULL,
	"amount" bigint NOT NULL,
	"bank" text NOT NULL,
	"bank_label" text NOT NULL,
	"status" text DEFAULT 'requested' NOT NULL,
	"note" text,
	"decided_by" text,
	"approved_at" timestamp with time zone,
	"paid_at" timestamp with time zone,
	"paid_reference" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "platform_invoices" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid()::text NOT NULL,
	"account_id" text NOT NULL,
	"number" text NOT NULL,
	"reference" text NOT NULL,
	"kind" text NOT NULL,
	"plan" text NOT NULL,
	"description" text NOT NULL,
	"licence_id" text,
	"instalment_no" integer,
	"period_start" timestamp with time zone,
	"period_end" timestamp with time zone,
	"list_amount" bigint NOT NULL,
	"markup" bigint DEFAULT 0 NOT NULL,
	"subtotal" bigint NOT NULL,
	"vat_bps" integer DEFAULT 750 NOT NULL,
	"vat" bigint DEFAULT 0 NOT NULL,
	"total" bigint NOT NULL,
	"currency" text DEFAULT 'NGN' NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"paid_at" timestamp with time zone,
	"paid_via" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_attempt_at" timestamp with time zone,
	"last_error" text,
	"reminders" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"provider_data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"bill_to" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "partners" ADD COLUMN "commission_cap" bigint;--> statement-breakpoint
ALTER TABLE "account_billing" ADD CONSTRAINT "account_billing_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "licences" ADD CONSTRAINT "licences_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner_assets" ADD CONSTRAINT "partner_assets_partner_id_partners_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner_commissions" ADD CONSTRAINT "partner_commissions_partner_id_partners_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner_commissions" ADD CONSTRAINT "partner_commissions_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner_commissions" ADD CONSTRAINT "partner_commissions_invoice_id_platform_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."platform_invoices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner_payouts" ADD CONSTRAINT "partner_payouts_partner_id_partners_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_invoices" ADD CONSTRAINT "platform_invoices_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_invoices" ADD CONSTRAINT "platform_invoices_licence_id_licences_id_fk" FOREIGN KEY ("licence_id") REFERENCES "public"."licences"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "partner_assets_uq" ON "partner_assets" USING btree ("partner_id","kind");--> statement-breakpoint
CREATE UNIQUE INDEX "partner_commissions_invoice_uq" ON "partner_commissions" USING btree ("invoice_id");--> statement-breakpoint
CREATE INDEX "partner_commissions_partner_idx" ON "partner_commissions" USING btree ("partner_id","month");--> statement-breakpoint
CREATE INDEX "partner_payouts_status_idx" ON "partner_payouts" USING btree ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "platform_invoices_number_uq" ON "platform_invoices" USING btree ("number");--> statement-breakpoint
CREATE UNIQUE INDEX "platform_invoices_reference_uq" ON "platform_invoices" USING btree ("reference");--> statement-breakpoint
CREATE INDEX "platform_invoices_account_idx" ON "platform_invoices" USING btree ("account_id","created_at");--> statement-breakpoint
CREATE INDEX "platform_invoices_due_idx" ON "platform_invoices" USING btree ("status","due_at");--> statement-breakpoint
CREATE UNIQUE INDEX "platform_invoices_instalment_uq" ON "platform_invoices" USING btree ("licence_id","instalment_no");