ALTER TABLE `deployment` ADD `build_node` text;--> statement-breakpoint
ALTER TABLE `deployment` ADD `place_after_build` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `node` ADD `builds` text DEFAULT 'any' NOT NULL;--> statement-breakpoint
ALTER TABLE `node_pool` ADD `builds` text DEFAULT 'any' NOT NULL;