CREATE TABLE `todo_board_message` (
	`id` text PRIMARY KEY NOT NULL,
	`todoId` text NOT NULL,
	`teamId` text NOT NULL,
	`seq` integer NOT NULL,
	`senderKind` text NOT NULL,
	`senderName` text NOT NULL,
	`sessionId` text,
	`mentions` text DEFAULT '[]' NOT NULL,
	`statusTag` text DEFAULT 'note' NOT NULL,
	`body` text NOT NULL,
	`attachmentIds` text DEFAULT '[]' NOT NULL,
	`clientMessageId` text,
	`createdAt` integer NOT NULL,
	FOREIGN KEY (`todoId`) REFERENCES `todo`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`teamId`) REFERENCES `team`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `todo_board_message_todo_seq_idx` ON `todo_board_message` (`todoId`,`seq`);--> statement-breakpoint
CREATE INDEX `todo_board_message_team_todo_idx` ON `todo_board_message` (`teamId`,`todoId`);--> statement-breakpoint
CREATE UNIQUE INDEX `todo_board_message_todo_client_idx` ON `todo_board_message` (`todoId`,`clientMessageId`);--> statement-breakpoint
CREATE TABLE `todo_swarm_state` (
	`todoId` text PRIMARY KEY NOT NULL,
	`teamId` text NOT NULL,
	`tier` text NOT NULL,
	`stage` text NOT NULL,
	`authorSessionId` text,
	`verifierSessionId` text,
	`bounceRound` integer DEFAULT 0 NOT NULL,
	`maxBounceRounds` integer DEFAULT 3 NOT NULL,
	`lastNotifiedAuthorSeq` integer DEFAULT 0 NOT NULL,
	`lastNotifiedVerifierSeq` integer DEFAULT 0 NOT NULL,
	`updatedAt` integer NOT NULL,
	FOREIGN KEY (`todoId`) REFERENCES `todo`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`teamId`) REFERENCES `team`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `todo_swarm_state_team_idx` ON `todo_swarm_state` (`teamId`);--> statement-breakpoint
CREATE INDEX `todo_swarm_state_verifier_session_idx` ON `todo_swarm_state` (`verifierSessionId`);--> statement-breakpoint
CREATE INDEX `todo_swarm_state_author_session_idx` ON `todo_swarm_state` (`authorSessionId`);