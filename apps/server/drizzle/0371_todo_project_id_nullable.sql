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
	`decisions` text DEFAULT '[]' NOT NULL,
	`lastNotifiedOwner` text DEFAULT 'none',
	`lastNotifiedWork` text DEFAULT '',
	`coordinatorTurn` text,
	`userSpecAttachmentIds` text DEFAULT '[]' NOT NULL,
	`userMessageAttachmentIds` text DEFAULT '[]' NOT NULL,
	`request` text,
	`app` text,
	FOREIGN KEY (`teamId`) REFERENCES `team`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`projectId`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
INSERT INTO `__new_todo`("id", "teamId", "projectId", "title", "spec", "correctionRequired", "phase", "phaseAt", "archivedAt", "seqNum", "orderIndex", "routeOverride", "latestBuildId", "lastRunAt", "hasChanges", "hasPlan", "sourceTodo", "blockedBy", "v", "createdBy", "ownerId", "turnOrigin", "sourceBuildId", "sourceKind", "sourceRef", "issueState", "supersededBy", "output", "decisions", "lastNotifiedOwner", "lastNotifiedWork", "coordinatorTurn", "userSpecAttachmentIds", "userMessageAttachmentIds", "request", "app") SELECT "id", "teamId", "projectId", "title", "spec", "correctionRequired", "phase", "phaseAt", "archivedAt", "seqNum", "orderIndex", "routeOverride", "latestBuildId", "lastRunAt", "hasChanges", "hasPlan", "sourceTodo", "blockedBy", "v", "createdBy", "ownerId", "turnOrigin", "sourceBuildId", "sourceKind", "sourceRef", "issueState", "supersededBy", "output", "decisions", "lastNotifiedOwner", "lastNotifiedWork", "coordinatorTurn", "userSpecAttachmentIds", "userMessageAttachmentIds", "request", "app" FROM `todo`;--> statement-breakpoint
DROP TABLE `todo`;--> statement-breakpoint
ALTER TABLE `__new_todo` RENAME TO `todo`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `todo_phase_idx` ON `todo` (`phase`);--> statement-breakpoint
CREATE INDEX `todo_teamId_archivedAt_idx` ON `todo` (`teamId`,`archivedAt`);--> statement-breakpoint
CREATE INDEX `todo_latestBuildId_idx` ON `todo` (`latestBuildId`);--> statement-breakpoint
CREATE INDEX `todo_projectId_idx` ON `todo` (`projectId`);--> statement-breakpoint
CREATE TRIGGER `todo_run_on_todo_insert` AFTER INSERT ON `todo`
WHEN NEW.`latestBuildId` IS NOT NULL
BEGIN
  INSERT INTO `todo_run` (`todoId`, `runId`, `createdAt`)
  SELECT NEW.`id`, NEW.`latestBuildId`, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
  WHERE NOT EXISTS (
    SELECT 1 FROM `todo_run` WHERE `todoId` = NEW.`id` AND `runId` = NEW.`latestBuildId`
  );
END;
--> statement-breakpoint
CREATE TRIGGER `todo_run_on_todo_relink` AFTER UPDATE OF `latestBuildId` ON `todo`
WHEN NEW.`latestBuildId` IS NOT NULL
BEGIN
  INSERT INTO `todo_run` (`todoId`, `runId`, `createdAt`)
  SELECT NEW.`id`, NEW.`latestBuildId`, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
  WHERE NOT EXISTS (
    SELECT 1 FROM `todo_run` WHERE `todoId` = NEW.`id` AND `runId` = NEW.`latestBuildId`
  );
END;
