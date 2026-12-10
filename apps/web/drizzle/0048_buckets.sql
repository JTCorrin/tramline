CREATE TABLE `bucket` (
	`id` text PRIMARY KEY NOT NULL,
	`service_id` text NOT NULL,
	`environment_id` text NOT NULL,
	`name` text NOT NULL,
	`account_id` text,
	`region` text NOT NULL,
	`status` text NOT NULL,
	`error` text,
	`objects` integer,
	`bytes` integer,
	`usage_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `bucket_name_unique` ON `bucket` (`name`);--> statement-breakpoint
CREATE UNIQUE INDEX `bucket_instance_uidx` ON `bucket` (`service_id`,`environment_id`);--> statement-breakpoint
CREATE TABLE `bucket_key` (
	`id` text PRIMARY KEY NOT NULL,
	`bucket_id` text NOT NULL,
	`service_id` text NOT NULL,
	`access_key_id` text,
	`secret_key` text,
	`provider_key_id` text,
	`status` text NOT NULL,
	`error` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`retry_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`bucket_id`) REFERENCES `bucket`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `bucket_key_bucket_idx` ON `bucket_key` (`bucket_id`);--> statement-breakpoint
CREATE INDEX `bucket_key_service_idx` ON `bucket_key` (`service_id`);--> statement-breakpoint
CREATE TABLE `bucket_storage` (
	`service_id` text PRIMARY KEY NOT NULL,
	`account_id` text NOT NULL,
	`region` text NOT NULL,
	FOREIGN KEY (`service_id`) REFERENCES `service`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`account_id`) REFERENCES `adapter_account`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
ALTER TABLE `deployment` ADD `bucket_grants` text DEFAULT '[]' NOT NULL;