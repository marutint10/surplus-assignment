CREATE TYPE "public"."attempt_result" AS ENUM('running', 'succeeded', 'failed', 'abandoned');--> statement-breakpoint
CREATE TYPE "public"."webhook_status" AS ENUM('pending', 'processing', 'retry_wait', 'completed', 'failed');--> statement-breakpoint
CREATE TABLE "processed_orders" (
	"event_id" text PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"processed_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "processing_attempts" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "processing_attempts_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"event_id" text NOT NULL,
	"attempt_number" integer NOT NULL,
	"worker_id" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"result" "attempt_result" NOT NULL,
	"error" text,
	CONSTRAINT "processing_attempts_event_ordinal_unique" UNIQUE("event_id","attempt_number"),
	CONSTRAINT "processing_attempts_positive_ordinal_check" CHECK ("processing_attempts"."attempt_number" > 0),
	CONSTRAINT "processing_attempts_finish_time_check" CHECK (("processing_attempts"."result" = 'running') = ("processing_attempts"."finished_at" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "webhook_events" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "webhook_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"event_id" text NOT NULL,
	"type" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" "webhook_status" DEFAULT 'pending' NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"attempts_in_cycle" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "webhook_events_event_id_unique" UNIQUE("event_id"),
	CONSTRAINT "webhook_events_attempt_budget_check" CHECK ("webhook_events"."attempt_count" >= 0
        AND "webhook_events"."attempts_in_cycle" >= 0
        AND "webhook_events"."max_attempts" > 0
        AND "webhook_events"."attempts_in_cycle" <= "webhook_events"."attempt_count"
        AND "webhook_events"."attempts_in_cycle" <= "webhook_events"."max_attempts"),
	CONSTRAINT "webhook_events_payload_object_check" CHECK (jsonb_typeof("webhook_events"."payload") = 'object')
);
--> statement-breakpoint
ALTER TABLE "processed_orders" ADD CONSTRAINT "processed_orders_event_id_webhook_events_event_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."webhook_events"("event_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "processing_attempts" ADD CONSTRAINT "processing_attempts_event_id_webhook_events_event_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."webhook_events"("event_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "processing_attempts_one_running_idx" ON "processing_attempts" USING btree ("event_id") WHERE "processing_attempts"."result" = 'running';--> statement-breakpoint
CREATE INDEX "webhook_events_due_idx" ON "webhook_events" USING btree ("next_attempt_at","id") WHERE "webhook_events"."status" IN ('pending', 'retry_wait');--> statement-breakpoint
CREATE INDEX "webhook_events_recovery_idx" ON "webhook_events" USING btree ("id") WHERE "webhook_events"."status" = 'processing';