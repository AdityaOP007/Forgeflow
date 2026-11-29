CREATE TYPE "public"."approval_decision" AS ENUM('pending', 'approved', 'rejected', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."deployment_action" AS ENUM('deploy', 'rollback', 'undeploy');--> statement-breakpoint
CREATE TABLE "approvals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"deployment_id" uuid NOT NULL,
	"requested_by" uuid NOT NULL,
	"decided_by" uuid,
	"decision" "approval_decision" DEFAULT 'pending' NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	CONSTRAINT "approvals_deployment_id_unique" UNIQUE("deployment_id")
);
--> statement-breakpoint
DROP INDEX "deployments_env_active_unique";--> statement-breakpoint
-- Rebuild deployment_status instead of ALTER TYPE ... ADD VALUE: values added that way
-- cannot be used until the transaction commits, and all pending migrations run in one.
ALTER TABLE "deployments" ALTER COLUMN "status" DROP DEFAULT;--> statement-breakpoint
ALTER TYPE "public"."deployment_status" RENAME TO "deployment_status_old";--> statement-breakpoint
CREATE TYPE "public"."deployment_status" AS ENUM('pending_approval', 'rejected', 'queued', 'in_progress', 'succeeded', 'failed', 'cancelled', 'rolled_back');--> statement-breakpoint
ALTER TABLE "deployments" ALTER COLUMN "status" TYPE "public"."deployment_status" USING "status"::text::"public"."deployment_status";--> statement-breakpoint
ALTER TABLE "deployments" ALTER COLUMN "status" SET DEFAULT 'queued';--> statement-breakpoint
DROP TYPE "public"."deployment_status_old";--> statement-breakpoint
ALTER TABLE "deployments" ADD COLUMN "action" "deployment_action" DEFAULT 'deploy' NOT NULL;--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_deployment_id_deployments_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."deployments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "approvals_decision_created_at_idx" ON "approvals" USING btree ("decision","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "deployments_env_active_unique" ON "deployments" USING btree ("environment_id") WHERE status IN ('pending_approval', 'queued', 'in_progress');--> statement-breakpoint
UPDATE "deployments" SET "action" = 'rollback' WHERE "rollback_of" IS NOT NULL;