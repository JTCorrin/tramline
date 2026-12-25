ALTER TABLE `backup_storage` ADD `allow_private` integer DEFAULT false NOT NULL;--> statement-breakpoint
-- Who saved an endpoint wasn't kept until now. An organization with an install admin in it is
-- taken to have that admin's word; anyone else's storage on a LAN has to be saved by one again.
UPDATE `backup_storage` SET `allow_private` = 1 WHERE `bucket_id` IS NULL AND `organization_id` IN (
	SELECT `member`.`organization_id` FROM `member`
	INNER JOIN `install_admin` ON `install_admin`.`user_id` = `member`.`user_id`
);
