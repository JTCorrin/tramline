CREATE TABLE `canvas_guide` (
	`id` text PRIMARY KEY NOT NULL,
	`environment_id` text NOT NULL,
	`guide` text NOT NULL,
	`service_id` text,
	`position_x` real NOT NULL,
	`position_y` real NOT NULL,
	`ticked` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`environment_id`) REFERENCES `environment`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`service_id`) REFERENCES `service`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `canvas_guide_environment_uidx` ON `canvas_guide` (`environment_id`,`guide`);