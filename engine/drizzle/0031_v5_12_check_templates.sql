-- Looksee 5.12: your own check templates (named sets of checks of any type,
-- applied to endpoints or sites in one step; built-in templates live in code).
-- Additive: a new table only. Item settings can hold credentials copied from
-- an endpoint's checks; the API masks them on every read.
CREATE TABLE "check_templates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"items" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
