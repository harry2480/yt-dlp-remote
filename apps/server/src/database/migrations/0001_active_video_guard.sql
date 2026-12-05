-- 同一動画 ID について、未実行の予約（scheduled）と未終了の録画（queued〜processing）が
-- 同時に存在しないようにする（要件定義 §9.11）。テーブルをまたぐ条件のため部分一意制約では表せず、トリガーで拒否する。
-- 予約から生成した録画ジョブ（schedule_id が一致するもの）は、同じトランザクションで予約を dispatched にするため除外する。
CREATE TRIGGER `schedules_active_video_guard_insert`
BEFORE INSERT ON `schedules`
WHEN NEW.`status` = 'scheduled'
BEGIN
	SELECT RAISE(ABORT, 'ACTIVE_VIDEO_CONFLICT')
	WHERE EXISTS (
		SELECT 1 FROM `recordings`
		WHERE `video_id` = NEW.`video_id` AND `status` IN ('queued', 'waiting', 'starting', 'recording', 'retrying', 'stopping', 'processing')
	);
END;--> statement-breakpoint
CREATE TRIGGER `schedules_active_video_guard_update`
BEFORE UPDATE OF `status`, `video_id` ON `schedules`
WHEN NEW.`status` = 'scheduled'
BEGIN
	SELECT RAISE(ABORT, 'ACTIVE_VIDEO_CONFLICT')
	WHERE EXISTS (
		SELECT 1 FROM `recordings`
		WHERE `video_id` = NEW.`video_id` AND `status` IN ('queued', 'waiting', 'starting', 'recording', 'retrying', 'stopping', 'processing')
			AND (`schedule_id` IS NULL OR `schedule_id` <> NEW.`id`)
	);
END;--> statement-breakpoint
CREATE TRIGGER `recordings_active_video_guard_insert`
BEFORE INSERT ON `recordings`
WHEN NEW.`status` IN ('queued', 'waiting', 'starting', 'recording', 'retrying', 'stopping', 'processing')
BEGIN
	SELECT RAISE(ABORT, 'ACTIVE_VIDEO_CONFLICT')
	WHERE EXISTS (
		SELECT 1 FROM `schedules`
		WHERE `video_id` = NEW.`video_id` AND `status` = 'scheduled'
			AND (NEW.`schedule_id` IS NULL OR `id` <> NEW.`schedule_id`)
	);
END;--> statement-breakpoint
CREATE TRIGGER `recordings_active_video_guard_update`
BEFORE UPDATE OF `status`, `video_id`, `schedule_id` ON `recordings`
WHEN NEW.`status` IN ('queued', 'waiting', 'starting', 'recording', 'retrying', 'stopping', 'processing')
BEGIN
	SELECT RAISE(ABORT, 'ACTIVE_VIDEO_CONFLICT')
	WHERE EXISTS (
		SELECT 1 FROM `schedules`
		WHERE `video_id` = NEW.`video_id` AND `status` = 'scheduled'
			AND (NEW.`schedule_id` IS NULL OR `id` <> NEW.`schedule_id`)
	);
END;
