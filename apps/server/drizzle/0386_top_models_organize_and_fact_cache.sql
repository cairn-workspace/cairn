CREATE TABLE `model_fact_cache` (
	`cacheKey` text PRIMARY KEY NOT NULL,
	`provider` text NOT NULL,
	`modelId` text NOT NULL,
	`source` text NOT NULL,
	`summary` text,
	`sourceUrl` text,
	`fetchedAt` integer NOT NULL,
	`expiresAt` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `team_top_models` ADD `autoOrganize` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `team_top_models` ADD `autoOrganizeIntervalHours` integer DEFAULT 168 NOT NULL;--> statement-breakpoint
ALTER TABLE `team_top_models` ADD `lastOrganizedAt` integer;--> statement-breakpoint
ALTER TABLE `team_top_models` ADD `lastInputFingerprint` text;
