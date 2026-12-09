CREATE TABLE "tax_chatwork_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"message_id" text NOT NULL,
	"room_id" text NOT NULL,
	"room_name" text,
	"account_id" text NOT NULL,
	"account_name" text NOT NULL,
	"body" text NOT NULL,
	"sent_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tax_chatwork_messages_message_id_unique" UNIQUE("message_id")
);
--> statement-breakpoint
CREATE INDEX "tax_chatwork_messages_sent_at_index" ON "tax_chatwork_messages" USING btree ("sent_at");