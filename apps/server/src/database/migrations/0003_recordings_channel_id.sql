-- チャンネル監視による自動録画の監視元（要件定義 FR-014、§9.2）。
-- drizzle-kit は ALTER TABLE ADD の外部キーに ON DELETE を出力しないため、手で ON DELETE SET NULL を付けている
-- （チャンネルを削除しても録画の履歴は残す）。テーブルを作り直さないため、0001 のトリガーには影響しない。
ALTER TABLE `recordings` ADD `channel_id` text REFERENCES channels(id) ON DELETE SET NULL;--> statement-breakpoint
CREATE INDEX `recordings_video_id_idx` ON `recordings` (`video_id`);--> statement-breakpoint
CREATE INDEX `recordings_channel_id_idx` ON `recordings` (`channel_id`);
