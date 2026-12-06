CREATE TABLE `channel_rules` (
	`id` text PRIMARY KEY NOT NULL,
	`channel_id` text NOT NULL,
	`days_of_week` text NOT NULL,
	`start_time` text NOT NULL,
	`duration_minutes` integer NOT NULL,
	`valid_until` text,
	`enabled` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`channel_id`) REFERENCES `channels`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "channel_rules_days_of_week_check" CHECK(json_valid("days_of_week")),
	CONSTRAINT "channel_rules_start_time_check" CHECK("start_time" glob '[0-2][0-9]:[0-5][0-9]'),
	CONSTRAINT "channel_rules_duration_check" CHECK("duration_minutes" between 1 and 1440),
	CONSTRAINT "channel_rules_valid_until_check" CHECK("valid_until" is null or "valid_until" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]')
);
--> statement-breakpoint
CREATE INDEX `channel_rules_channel_id_idx` ON `channel_rules` (`channel_id`);