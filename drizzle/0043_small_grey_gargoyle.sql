CREATE TABLE "cash_balance_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"as_of" date NOT NULL,
	"amount" integer NOT NULL,
	"source" text DEFAULT 'manual' NOT NULL,
	"memo" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cashflow_fixed_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"direction" text NOT NULL,
	"amount" integer DEFAULT 0 NOT NULL,
	"day" integer NOT NULL,
	"start_month" date NOT NULL,
	"end_month" date,
	"one_time" boolean DEFAULT false NOT NULL,
	"variable" boolean DEFAULT false NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"memo" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cashflow_month_amounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"item_id" uuid NOT NULL,
	"year" integer NOT NULL,
	"month" integer NOT NULL,
	"amount" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cashflow_month_amounts_item_id_year_month_unique" UNIQUE("item_id","year","month")
);
--> statement-breakpoint
CREATE TABLE "forecast_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"year" integer NOT NULL,
	"month" integer NOT NULL,
	"taken_at" timestamp with time zone DEFAULT now() NOT NULL,
	"balance_as_of" date NOT NULL,
	"balance_amount" integer NOT NULL,
	"payload" jsonb NOT NULL,
	CONSTRAINT "forecast_snapshots_year_month_unique" UNIQUE("year","month")
);
--> statement-breakpoint
ALTER TABLE "cashflow_month_amounts" ADD CONSTRAINT "cashflow_month_amounts_item_id_cashflow_fixed_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."cashflow_fixed_items"("id") ON DELETE cascade ON UPDATE no action;