ALTER TABLE "deployments" ADD COLUMN "gitops_commit_sha" text;--> statement-breakpoint
ALTER TABLE "deployments" ADD COLUMN "argocd_sync_status" text;--> statement-breakpoint
ALTER TABLE "deployments" ADD COLUMN "argocd_health_status" text;--> statement-breakpoint
ALTER TABLE "environments" ADD COLUMN "gitops_revision" text;--> statement-breakpoint
ALTER TABLE "environments" ADD COLUMN "argocd_sync_status" text;--> statement-breakpoint
ALTER TABLE "environments" ADD COLUMN "argocd_health_status" text;--> statement-breakpoint
ALTER TABLE "environments" ADD COLUMN "argocd_message" text;--> statement-breakpoint
ALTER TABLE "environments" ADD COLUMN "observed_restarts" integer;