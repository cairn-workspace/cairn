-- Rebuild `automation_run` to admit the `skipped_running` status that records a
-- skipIfRunning skip. Matches `apps/server/src/db/schema/notifications.ts` and
-- preserves all existing rows. The rename-first order keeps the CHECK constraints
-- qualified with the final table name.
ALTER TABLE `automation_run` RENAME TO `__old_automation_run`;
--> statement-breakpoint
CREATE TABLE `automation_run` (
  `id` text PRIMARY KEY NOT NULL,
  `scheduleId` text NOT NULL,
  `teamId` text NOT NULL,
  `threadId` text,
  `triggerKind` text NOT NULL,
  `triggerKey` text,
  `status` text NOT NULL,
  `precheckExitCode` integer,
  `precheckOutput` text,
  `tokensUsed` integer DEFAULT 0 NOT NULL,
  `causedByAutomationId` text,
  `error` text,
  `sessionId` text,
  `createdAt` integer NOT NULL,
  `startedAt` integer,
  `finishedAt` integer,
  FOREIGN KEY (`scheduleId`) REFERENCES `schedule`(`id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`teamId`) REFERENCES `team`(`id`) ON UPDATE no action ON DELETE cascade,
  CONSTRAINT `automation_run_trigger_kind` CHECK(`automation_run`.`triggerKind` in ('schedule', 'webhook', 'event', 'timeout', 'manual')),
  CONSTRAINT `automation_run_status` CHECK(`automation_run`.`status` in ('accepted', 'skipped_precheck', 'skipped_filter', 'skipped_running', 'duplicate', 'started', 'no_update', 'completed', 'failed', 'paused_retry_cap', 'paused_human_takeover', 'timed_out'))
);
--> statement-breakpoint
INSERT INTO `automation_run`(`id`, `scheduleId`, `teamId`, `threadId`, `triggerKind`, `triggerKey`, `status`, `precheckExitCode`, `precheckOutput`, `tokensUsed`, `causedByAutomationId`, `error`, `sessionId`, `createdAt`, `startedAt`, `finishedAt`) SELECT `id`, `scheduleId`, `teamId`, `threadId`, `triggerKind`, `triggerKey`, `status`, `precheckExitCode`, `precheckOutput`, `tokensUsed`, `causedByAutomationId`, `error`, `sessionId`, `createdAt`, `startedAt`, `finishedAt` FROM `__old_automation_run`;
--> statement-breakpoint
DROP TABLE `__old_automation_run`;
--> statement-breakpoint
CREATE INDEX `automation_run_schedule_created_idx` ON `automation_run` (`scheduleId`, `createdAt` DESC);
--> statement-breakpoint
CREATE UNIQUE INDEX `automation_run_schedule_trigger_unique` ON `automation_run` (`scheduleId`, `triggerKey`) WHERE `automation_run`.`triggerKey` is not null;
