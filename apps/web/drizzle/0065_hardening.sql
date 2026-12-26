CREATE TABLE `github_delivery` (
	`id` text PRIMARY KEY NOT NULL,
	`received_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `github_delivery_received_idx` ON `github_delivery` (`received_at`);--> statement-breakpoint
DROP INDEX `custom_domain_hostname_unique`;--> statement-breakpoint
CREATE INDEX `custom_domain_hostname_idx` ON `custom_domain` (`hostname`);--> statement-breakpoint
CREATE UNIQUE INDEX `custom_domain_verified_idx` ON `custom_domain` (`hostname`) WHERE "custom_domain"."status" = 'verified';