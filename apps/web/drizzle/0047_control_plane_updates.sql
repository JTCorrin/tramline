CREATE TABLE `control_plane_update` (
	`id` text PRIMARY KEY NOT NULL,
	`version` text NOT NULL,
	`from_version` text NOT NULL,
	`web_image` text NOT NULL,
	`agent_image` text NOT NULL,
	`container` text NOT NULL,
	`node_id` text NOT NULL,
	`state` text NOT NULL,
	`detail` text,
	`error` text,
	`requested_by` text,
	`requested_at` text NOT NULL,
	`finished_at` text,
	FOREIGN KEY (`node_id`) REFERENCES `node`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`requested_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
