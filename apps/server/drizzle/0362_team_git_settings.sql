ALTER TABLE `team` ADD `gitBranchPrefix` text DEFAULT 'cairn' NOT NULL;--> statement-breakpoint
ALTER TABLE `team` ADD `gitAutoFixNewPrs` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `machine` ADD `worktrees` text;