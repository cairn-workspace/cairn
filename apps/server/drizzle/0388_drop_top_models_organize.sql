DROP TABLE `model_fact_cache`;--> statement-breakpoint
ALTER TABLE `team_top_models` DROP COLUMN `autoOrganize`;--> statement-breakpoint
ALTER TABLE `team_top_models` DROP COLUMN `autoOrganizeIntervalHours`;--> statement-breakpoint
ALTER TABLE `team_top_models` DROP COLUMN `lastOrganizedAt`;--> statement-breakpoint
ALTER TABLE `team_top_models` DROP COLUMN `lastInputFingerprint`;