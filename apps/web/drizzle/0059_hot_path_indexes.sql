DROP INDEX `cron_run_deployment_idx`;--> statement-breakpoint
CREATE INDEX `cron_run_status_idx` ON `cron_run` (`status`);--> statement-breakpoint
CREATE INDEX `cron_run_deployment_idx` ON `cron_run` (`deployment_id`,`trigger`,`scheduled_for`);--> statement-breakpoint
CREATE INDEX `deployment_environment_idx` ON `deployment` (`environment_id`,`service_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `access_log_environment_idx` ON `access_log` (`environment_id`);--> statement-breakpoint
CREATE INDEX `container_metric_deployment_idx` ON `container_metric` (`deployment_id`);--> statement-breakpoint
CREATE INDEX `container_metric_environment_idx` ON `container_metric` (`environment_id`);--> statement-breakpoint
CREATE INDEX `security_event_environment_idx` ON `security_event` (`environment_id`);