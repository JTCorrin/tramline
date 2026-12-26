CREATE TABLE `nodes_guide` (
	`id` text PRIMARY KEY NOT NULL,
	`guide` text NOT NULL,
	`node_id` text,
	`ticked` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`node_id`) REFERENCES `node`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `nodes_guide_guide_unique` ON `nodes_guide` (`guide`);