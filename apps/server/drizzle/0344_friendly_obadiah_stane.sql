ALTER TABLE `oar_session_followup` ADD `failure_streak` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `oar_session_followup` ADD `failure_cause` text;