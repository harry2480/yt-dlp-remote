CREATE TABLE `channels` (
	`id` text PRIMARY KEY NOT NULL,
	`youtube_channel_id` text NOT NULL,
	`name` text NOT NULL,
	`enabled` integer NOT NULL,
	`quality` text NOT NULL,
	`include_keywords` text DEFAULT '[]' NOT NULL,
	`exclude_keywords` text DEFAULT '[]' NOT NULL,
	`last_checked_at` integer,
	`last_error` text,
	`consecutive_errors` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "channels_quality_check" CHECK("quality" in ('best', '2160p', '1440p', '1080p', '720p', '480p', 'audio_only')),
	CONSTRAINT "channels_consecutive_errors_check" CHECK("consecutive_errors" >= 0),
	CONSTRAINT "channels_include_keywords_check" CHECK(json_valid("include_keywords")),
	CONSTRAINT "channels_exclude_keywords_check" CHECK(json_valid("exclude_keywords"))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `channels_youtube_channel_id_uq` ON `channels` (`youtube_channel_id`);