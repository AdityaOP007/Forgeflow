CREATE TABLE "system_checks" (
	"name" text PRIMARY KEY NOT NULL,
	"ok" boolean NOT NULL,
	"message" text NOT NULL,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL
);
