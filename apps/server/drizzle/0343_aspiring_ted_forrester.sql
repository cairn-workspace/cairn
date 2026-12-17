CREATE INDEX `build_todoId_idx` ON `build` (`todoId`);--> statement-breakpoint
CREATE INDEX `build_createdAt_idx` ON `build` (`createdAt`);--> statement-breakpoint
CREATE INDEX `chief_message_createdAt_idx` ON `chief_message` (`createdAt`);--> statement-breakpoint
CREATE INDEX `chief_thread_teamId_idx` ON `chief_thread` (`teamId`);--> statement-breakpoint
CREATE INDEX `chief_turn_usage_firstReportAt_idx` ON `chief_turn_usage` (`firstReportAt`);--> statement-breakpoint
CREATE INDEX `coordinator_input_thread_createdAt_idx` ON `coordinator_input` (`threadId`,`createdAt`);--> statement-breakpoint
CREATE INDEX `coordinator_input_state_kind_idx` ON `coordinator_input` (`state`,`kind`);--> statement-breakpoint
CREATE INDEX `todo_teamId_archivedAt_idx` ON `todo` (`teamId`,`archivedAt`);--> statement-breakpoint
CREATE INDEX `todo_latestBuildId_idx` ON `todo` (`latestBuildId`);--> statement-breakpoint
CREATE INDEX `todo_projectId_idx` ON `todo` (`projectId`);--> statement-breakpoint
CREATE INDEX `computer_team_kind_idx` ON `computer` (`teamId`,`kind`);--> statement-breakpoint
CREATE INDEX `computer_machineId_idx` ON `computer` (`machineId`);--> statement-breakpoint
CREATE INDEX `provider_team_providerId_idx` ON `provider` (`teamId`,`providerId`);--> statement-breakpoint
CREATE INDEX `secret_teamId_idx` ON `secret` (`teamId`);--> statement-breakpoint
CREATE INDEX `notification_team_user_readAt_idx` ON `notification` (`teamId`,`userId`,`readAt`);