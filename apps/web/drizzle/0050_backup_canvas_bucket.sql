ALTER TABLE `backup_storage` ADD `bucket_id` text REFERENCES bucket(id) ON DELETE set null;
