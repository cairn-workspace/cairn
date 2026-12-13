ALTER TABLE `session` ADD `parent_session_id` text REFERENCES `session`(`id`) ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE `session` ADD `workspace_mode` text;--> statement-breakpoint
ALTER TABLE `session` ADD `shared_write` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `session` ADD `queued_at` integer;--> statement-breakpoint
CREATE INDEX `session_parent_session_idx` ON `session` (`parent_session_id`);--> statement-breakpoint
CREATE TABLE `helper_report` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL REFERENCES `team`(`id`),
	`helper_session_id` text NOT NULL REFERENCES `session`(`id`) ON DELETE CASCADE,
	`parent_session_id` text NOT NULL REFERENCES `session`(`id`) ON DELETE CASCADE,
	`turn` integer NOT NULL,
	`outcome` text NOT NULL,
	`summary` text NOT NULL,
	`branch` text,
	`head_sha` text,
	`diffstat` text,
	`shared_write` integer DEFAULT 0 NOT NULL,
	`delivery_state` text DEFAULT 'pending' NOT NULL,
	`created_at` integer NOT NULL,
	`delivered_at` integer
);--> statement-breakpoint
CREATE UNIQUE INDEX `helper_report_helper_turn_idx` ON `helper_report` (`helper_session_id`, `turn`);--> statement-breakpoint
CREATE INDEX `helper_report_parent_delivery_idx` ON `helper_report` (`parent_session_id`, `delivery_state`);--> statement-breakpoint
CREATE TABLE `agent_profile` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL REFERENCES `team`(`id`),
	`name` text NOT NULL,
	`runtime` text NOT NULL,
	`model` text,
	`effort` text,
	`account_id` text,
	`notes` text DEFAULT '' NOT NULL,
	`roles` text NOT NULL,
	`metered_approved` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX `agent_profile_team_name_idx` ON `agent_profile` (`team_id`, `name`);
