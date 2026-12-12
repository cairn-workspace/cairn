CREATE TABLE `oar_session_followup` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`team_id` text NOT NULL,
	`machine_id` text NOT NULL,
	`client_message_id` text NOT NULL,
	`text` text NOT NULL,
	`state` text NOT NULL,
	`target_epoch` integer,
	`user_record_emitted` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `oar_session_followup_session_client_idx` ON `oar_session_followup` (`session_id`,`client_message_id`);
--> statement-breakpoint
CREATE INDEX `oar_session_followup_machine_state_idx` ON `oar_session_followup` (`machine_id`,`state`);
--> statement-breakpoint
CREATE INDEX `oar_session_followup_session_state_idx` ON `oar_session_followup` (`session_id`,`state`);
