CREATE TABLE `handoff_routing_receipt` (
	`teamId` text NOT NULL,
	`handoffRequestId` text NOT NULL,
	`action` text NOT NULL,
	`sourceTodoId` text,
	`targetTodoId` text NOT NULL,
	`targetSessionId` text,
	`receiptClientMessageId` text NOT NULL,
	`receiptStatus` text DEFAULT 'delivered' NOT NULL,
	`receiptMessageId` text,
	`ownerMessageIds` text,
	`createdAt` integer NOT NULL,
	PRIMARY KEY(`teamId`, `handoffRequestId`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `handoff_routing_receipt_team_client_idx` ON `handoff_routing_receipt` (`teamId`,`receiptClientMessageId`);--> statement-breakpoint
CREATE INDEX `handoff_routing_receipt_source_idx` ON `handoff_routing_receipt` (`teamId`,`sourceTodoId`);--> statement-breakpoint
CREATE TABLE `worker_scope_lease` (
	`sessionId` text PRIMARY KEY NOT NULL,
	`teamId` text NOT NULL,
	`todoId` text,
	`repo` text NOT NULL,
	`repoKey` text NOT NULL,
	`issueId` text,
	`plannedScopes` text NOT NULL,
	`touchedFiles` text NOT NULL,
	`alertedOverlaps` text NOT NULL,
	`acquiredAt` integer NOT NULL,
	`releasedAt` integer
);
--> statement-breakpoint
CREATE INDEX `worker_scope_lease_team_repo_active_idx` ON `worker_scope_lease` (`teamId`,`repoKey`,`releasedAt`);--> statement-breakpoint
CREATE INDEX `worker_scope_lease_team_active_idx` ON `worker_scope_lease` (`teamId`,`releasedAt`);--> statement-breakpoint
CREATE TABLE `worker_scope_wait` (
	`sessionId` text PRIMARY KEY NOT NULL,
	`teamId` text NOT NULL,
	`blockerSessionId` text NOT NULL,
	`projectId` text NOT NULL,
	`issueId` text,
	`plannedScopes` text,
	`preferredMachineId` text,
	`createdAt` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `worker_scope_wait_blocker_idx` ON `worker_scope_wait` (`blockerSessionId`,`createdAt`,`sessionId`);--> statement-breakpoint
CREATE INDEX `worker_scope_wait_team_idx` ON `worker_scope_wait` (`teamId`,`createdAt`);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_todo` (
	`id` text PRIMARY KEY NOT NULL,
	`teamId` text NOT NULL,
	`projectId` text,
	`title` text NOT NULL,
	`spec` text DEFAULT '' NOT NULL,
	`correctionRequired` integer DEFAULT false NOT NULL,
	`phase` text DEFAULT 'todo' NOT NULL,
	`phaseAt` integer NOT NULL,
	`archivedAt` integer,
	`seqNum` integer NOT NULL,
	`orderIndex` real DEFAULT 0 NOT NULL,
	`routeOverride` text,
	`latestBuildId` text,
	`lastRunAt` integer,
	`hasChanges` integer DEFAULT false NOT NULL,
	`hasPlan` integer DEFAULT false NOT NULL,
	`sourceTodo` text,
	`blockedBy` text,
	`v` integer DEFAULT 1 NOT NULL,
	`createdBy` text,
	`ownerId` text,
	`turnOrigin` text,
	`sourceBuildId` text,
	`sourceKind` text,
	`sourceRef` text,
	`issueState` text,
	`supersededBy` text,
	`output` text DEFAULT 'code' NOT NULL,
	`mode` text DEFAULT 'execute' NOT NULL,
	`decisions` text DEFAULT '[]' NOT NULL,
	`lastNotifiedOwner` text DEFAULT 'none',
	`lastNotifiedWork` text DEFAULT '',
	`coordinatorTurn` text,
	`userSpecAttachmentIds` text DEFAULT '[]' NOT NULL,
	`userMessageAttachmentIds` text DEFAULT '[]' NOT NULL,
	`request` text,
	`app` text,
	`mergeRequestMessageId` text,
	FOREIGN KEY (`teamId`) REFERENCES `team`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`projectId`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
INSERT INTO `__new_todo`("id", "teamId", "projectId", "title", "spec", "correctionRequired", "phase", "phaseAt", "archivedAt", "seqNum", "orderIndex", "routeOverride", "latestBuildId", "lastRunAt", "hasChanges", "hasPlan", "sourceTodo", "blockedBy", "v", "createdBy", "ownerId", "turnOrigin", "sourceBuildId", "sourceKind", "sourceRef", "issueState", "supersededBy", "output", "mode", "decisions", "lastNotifiedOwner", "lastNotifiedWork", "coordinatorTurn", "userSpecAttachmentIds", "userMessageAttachmentIds", "request", "app", "mergeRequestMessageId") SELECT "id", "teamId", "projectId", "title", "spec", "correctionRequired", "phase", "phaseAt", "archivedAt", "seqNum", "orderIndex", "routeOverride", "latestBuildId", "lastRunAt", "hasChanges", "hasPlan", "sourceTodo", "blockedBy", "v", "createdBy", "ownerId", "turnOrigin", "sourceBuildId", "sourceKind", "sourceRef", "issueState", "supersededBy", "output", "mode", "decisions", "lastNotifiedOwner", "lastNotifiedWork", "coordinatorTurn", "userSpecAttachmentIds", "userMessageAttachmentIds", "request", "app", "mergeRequestMessageId" FROM `todo`;--> statement-breakpoint
DROP TABLE `todo`;--> statement-breakpoint
ALTER TABLE `__new_todo` RENAME TO `todo`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `todo_phase_idx` ON `todo` (`phase`);--> statement-breakpoint
CREATE INDEX `todo_teamId_archivedAt_idx` ON `todo` (`teamId`,`archivedAt`);--> statement-breakpoint
CREATE INDEX `todo_latestBuildId_idx` ON `todo` (`latestBuildId`);--> statement-breakpoint
CREATE INDEX `todo_projectId_idx` ON `todo` (`projectId`);