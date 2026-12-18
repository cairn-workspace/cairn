CREATE TABLE `todo_run` (
	`todoId` text NOT NULL,
	`runId` text NOT NULL,
	`createdAt` integer NOT NULL,
	PRIMARY KEY(`todoId`, `runId`),
	FOREIGN KEY (`todoId`) REFERENCES `todo`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `todo_run_runId_idx` ON `todo_run` (`runId`);
--> statement-breakpoint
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
--> statement-breakpoint
CREATE TRIGGER `todo_run_on_build_insert` AFTER INSERT ON `build`
BEGIN
  INSERT INTO `todo_run` (`todoId`, `runId`, `createdAt`)
  SELECT NEW.`todoId`, NEW.`id`, NEW.`createdAt`
  WHERE NOT EXISTS (
    SELECT 1 FROM `todo_run` WHERE `todoId` = NEW.`todoId` AND `runId` = NEW.`id`
  );
END;
--> statement-breakpoint
INSERT OR IGNORE INTO `todo_run` (`todoId`, `runId`, `createdAt`)
SELECT json_extract(m.`content`, '$.call.result.todoId'),
       json_extract(m.`content`, '$.call.result.workerSessionId'),
       m.`createdAt`
FROM `chief_message` m
JOIN `todo` t ON t.`id` = json_extract(m.`content`, '$.call.result.todoId')
WHERE m.`id` LIKE 'dispatch-call-%'
  AND json_valid(m.`content`)
  AND json_extract(m.`content`, '$.call.result.workerSessionId') IS NOT NULL;
--> statement-breakpoint
INSERT OR IGNORE INTO `todo_run` (`todoId`, `runId`, `createdAt`)
SELECT b.`todoId`, b.`id`, b.`createdAt` FROM `build` b JOIN `todo` t ON t.`id` = b.`todoId`;
--> statement-breakpoint
INSERT OR IGNORE INTO `todo_run` (`todoId`, `runId`, `createdAt`)
SELECT t.`id`, t.`latestBuildId`, COALESCE(s.`createdAt`, t.`lastRunAt`, t.`phaseAt`)
FROM `todo` t
LEFT JOIN `session` s ON s.`id` = t.`latestBuildId`
WHERE t.`latestBuildId` IS NOT NULL;
