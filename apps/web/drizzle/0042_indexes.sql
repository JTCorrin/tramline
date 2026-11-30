CREATE INDEX IF NOT EXISTS `deployment_status_idx` ON `deployment` (`status`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `deployment_node_idx` ON `deployment` (`node_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `container_node_idx` ON `container` (`node_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `build_node_idx` ON `build` (`node_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `custom_domain_instance_idx` ON `custom_domain` (`service_id`, `environment_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `volume_node_idx` ON `volume` (`node_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `variable_service_idx` ON `variable` (`service_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `sealed_variable_service_idx` ON `sealed_variable` (`service_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `staged_change_service_idx` ON `staged_change` (`service_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `api_token_org_idx` ON `api_token` (`organization_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `api_token_user_idx` ON `api_token` (`user_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `oidc_trust_org_idx` ON `oidc_trust` (`organization_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `oidc_trust_repo_idx` ON `oidc_trust` (`repository`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `org_invite_org_idx` ON `org_invite` (`organization_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `github_installation_org_idx` ON `github_installation` (`organization_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `backup_org_created_idx` ON `backup` (`organization_id`, `created_at`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `backup_status_idx` ON `backup` (`status`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `restore_status_idx` ON `restore` (`status`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `drill_status_idx` ON `drill` (`status`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `node_metric_step_bucket_idx` ON `node_metric` (`step`, `bucket`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `container_metric_step_bucket_idx` ON `container_metric` (`step`, `bucket`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `security_event_bucket_idx` ON `security_event` (`bucket`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `alert_node_open_idx` ON `alert` (`node_id`, `resolved_at`);
