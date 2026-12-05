CREATE TABLE `api_tokens` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`token_hash` text NOT NULL,
	`scopes` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_used_at` integer,
	`expires_at` integer,
	`revoked_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `api_tokens_token_hash_uq` ON `api_tokens` (`token_hash`);--> statement-breakpoint
CREATE TABLE `events` (
	`id` text PRIMARY KEY NOT NULL,
	`recording_id` text,
	`schedule_id` text,
	`event_type` text NOT NULL,
	`severity` text NOT NULL,
	`payload` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`recording_id`) REFERENCES `recordings`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`schedule_id`) REFERENCES `schedules`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `events_recording_id_idx` ON `events` (`recording_id`);--> statement-breakpoint
CREATE INDEX `events_created_at_idx` ON `events` (`created_at`);--> statement-breakpoint
CREATE TABLE `notification_outbox` (
	`id` text PRIMARY KEY NOT NULL,
	`event_id` text NOT NULL,
	`destination` text NOT NULL,
	`status` text NOT NULL,
	`attempt_count` integer DEFAULT 0 NOT NULL,
	`next_retry_at` integer,
	`sent_at` integer,
	`last_error` text,
	FOREIGN KEY (`event_id`) REFERENCES `events`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `notification_outbox_event_destination_uq` ON `notification_outbox` (`event_id`,`destination`);--> statement-breakpoint
CREATE INDEX `notification_outbox_status_next_retry_idx` ON `notification_outbox` (`status`,`next_retry_at`);--> statement-breakpoint
CREATE TABLE `recording_attempts` (
	`id` text PRIMARY KEY NOT NULL,
	`recording_id` text NOT NULL,
	`attempt_number` integer NOT NULL,
	`process_id` integer,
	`process_group_id` integer,
	`process_started_at` integer,
	`started_at` integer,
	`finished_at` integer,
	`exit_code` integer,
	`exit_signal` text,
	`status` text NOT NULL,
	`error_message` text,
	FOREIGN KEY (`recording_id`) REFERENCES `recordings`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "recording_attempts_number_check" CHECK("recording_attempts"."attempt_number" >= 1)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `recording_attempts_number_uq` ON `recording_attempts` (`recording_id`,`attempt_number`);--> statement-breakpoint
CREATE TABLE `recording_files` (
	`id` text PRIMARY KEY NOT NULL,
	`recording_id` text NOT NULL,
	`attempt_id` text,
	`file_path` text NOT NULL,
	`file_type` text NOT NULL,
	`container_format` text,
	`video_codec` text,
	`audio_codec` text,
	`file_size` integer,
	`duration_seconds` integer,
	`verification_status` text NOT NULL,
	`availability_status` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`recording_id`) REFERENCES `recordings`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`attempt_id`) REFERENCES `recording_attempts`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `recording_files_path_uq` ON `recording_files` (`file_path`);--> statement-breakpoint
CREATE INDEX `recording_files_recording_id_idx` ON `recording_files` (`recording_id`);--> statement-breakpoint
CREATE TABLE `recordings` (
	`id` text PRIMARY KEY NOT NULL,
	`schedule_id` text,
	`video_id` text NOT NULL,
	`source_url` text NOT NULL,
	`title` text,
	`channel_name` text,
	`thumbnail_url` text,
	`status` text NOT NULL,
	`requested_quality` text NOT NULL,
	`actual_quality` text,
	`live_from_start` integer NOT NULL,
	`wait_for_live` integer NOT NULL,
	`max_wait_seconds` integer,
	`end_type` text NOT NULL,
	`end_at` integer,
	`duration_seconds` integer,
	`output_directory` text,
	`notification_enabled` integer NOT NULL,
	`stop_reason` text,
	`stop_requested_at` integer,
	`requested_at` integer NOT NULL,
	`started_at` integer,
	`finished_at` integer,
	`retry_count` integer DEFAULT 0 NOT NULL,
	`error_code` text,
	`error_message` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`schedule_id`) REFERENCES `schedules`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "recordings_status_check" CHECK("recordings"."status" in ('queued', 'waiting', 'starting', 'recording', 'retrying', 'stopping', 'processing', 'completed', 'partial', 'failed', 'interrupted', 'cancelled', 'missed')),
	CONSTRAINT "recordings_quality_check" CHECK("recordings"."requested_quality" in ('best', '2160p', '1440p', '1080p', '720p', '480p', 'audio_only')),
	CONSTRAINT "recordings_end_type_check" CHECK("recordings"."end_type" in ('stream_end', 'end_at', 'duration', 'manual')),
	CONSTRAINT "recordings_stop_reason_check" CHECK("recordings"."stop_reason" is null or "recordings"."stop_reason" in ('stream_ended', 'user_requested', 'scheduled_end', 'duration_limit', 'maximum_duration', 'disk_full', 'network_error', 'process_error', 'host_shutdown', 'unknown')),
	CONSTRAINT "recordings_retry_count_check" CHECK("recordings"."retry_count" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `recordings_schedule_id_uq` ON `recordings` (`schedule_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `recordings_active_video_id_uq` ON `recordings` (`video_id`) WHERE "recordings"."status" in ('queued', 'waiting', 'starting', 'recording', 'retrying', 'stopping', 'processing');--> statement-breakpoint
CREATE INDEX `recordings_status_idx` ON `recordings` (`status`);--> statement-breakpoint
CREATE INDEX `recordings_created_at_idx` ON `recordings` (`created_at`);--> statement-breakpoint
CREATE TABLE `schedules` (
	`id` text PRIMARY KEY NOT NULL,
	`video_id` text NOT NULL,
	`source_url` text NOT NULL,
	`scheduled_at` integer NOT NULL,
	`trigger_type` text NOT NULL,
	`end_type` text NOT NULL,
	`end_at` integer,
	`duration_seconds` integer,
	`wait_for_live` integer NOT NULL,
	`max_wait_seconds` integer,
	`live_from_start` integer NOT NULL,
	`quality` text NOT NULL,
	`output_directory` text,
	`notification_enabled` integer NOT NULL,
	`status` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "schedules_status_check" CHECK("schedules"."status" in ('scheduled', 'dispatched', 'cancelled', 'missed', 'failed')),
	CONSTRAINT "schedules_quality_check" CHECK("schedules"."quality" in ('best', '2160p', '1440p', '1080p', '720p', '480p', 'audio_only')),
	CONSTRAINT "schedules_end_type_check" CHECK("schedules"."end_type" in ('stream_end', 'end_at', 'duration', 'manual'))
);
--> statement-breakpoint
CREATE INDEX `schedules_status_scheduled_at_idx` ON `schedules` (`status`,`scheduled_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `schedules_active_video_id_uq` ON `schedules` (`video_id`) WHERE "schedules"."status" = 'scheduled';--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`token_hash` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`last_used_at` integer,
	`revoked_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sessions_token_hash_uq` ON `sessions` (`token_hash`);--> statement-breakpoint
CREATE TABLE `settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL,
	`updated_at` integer NOT NULL
);
