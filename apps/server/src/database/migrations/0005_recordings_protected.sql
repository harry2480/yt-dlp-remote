-- 録画の保護（要件定義 §8.5、§9.2）。保護を付けた録画は自動削除の対象外にする。既存の録画は保護なし（0）。
-- テーブルを作り直さないため、0001 のトリガーには影響しない。
ALTER TABLE `recordings` ADD `protected` integer DEFAULT false NOT NULL;
