PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_token_usage` (
	`buildId` text NOT NULL,
	`model` text NOT NULL,
	`accountId` text DEFAULT '' NOT NULL,
	`input` integer DEFAULT 0 NOT NULL,
	`output` integer DEFAULT 0 NOT NULL,
	`cacheRead` integer DEFAULT 0 NOT NULL,
	`cacheWrite` integer DEFAULT 0 NOT NULL,
	`costInput` real,
	`costOutput` real,
	`costCacheRead` real,
	`costCacheWrite` real,
	`costTotal` real,
	PRIMARY KEY(`buildId`, `model`, `accountId`)
);
--> statement-breakpoint
INSERT INTO `__new_token_usage`("buildId", "model", "accountId", "input", "output", "cacheRead", "cacheWrite", "costInput", "costOutput", "costCacheRead", "costCacheWrite", "costTotal") SELECT "buildId", "model", '', "input", "output", "cacheRead", "cacheWrite", "costInput", "costOutput", "costCacheRead", "costCacheWrite", "costTotal" FROM `token_usage`;--> statement-breakpoint
DROP TABLE `token_usage`;--> statement-breakpoint
ALTER TABLE `__new_token_usage` RENAME TO `token_usage`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `token_usage_account_idx` ON `token_usage` (`accountId`);--> statement-breakpoint
CREATE TABLE `__new_chief_turn_usage` (
	`stepId` text NOT NULL,
	`threadId` text NOT NULL,
	`model` text NOT NULL,
	`accountId` text DEFAULT '' NOT NULL,
	`input` integer DEFAULT 0 NOT NULL,
	`output` integer DEFAULT 0 NOT NULL,
	`cacheRead` integer DEFAULT 0 NOT NULL,
	`cacheWrite` integer DEFAULT 0 NOT NULL,
	`cacheWrite1h` integer DEFAULT 0 NOT NULL,
	`ttftMs` integer,
	`contextTokens` integer,
	`contextWindow` integer,
	`compactAt` integer,
	`createdAt` integer NOT NULL,
	`firstReportAt` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`stepId`, `model`, `accountId`)
);
--> statement-breakpoint
INSERT INTO `__new_chief_turn_usage`("stepId", "threadId", "model", "accountId", "input", "output", "cacheRead", "cacheWrite", "cacheWrite1h", "ttftMs", "contextTokens", "contextWindow", "compactAt", "createdAt", "firstReportAt") SELECT "stepId", "threadId", "model", '', "input", "output", "cacheRead", "cacheWrite", "cacheWrite1h", "ttftMs", "contextTokens", "contextWindow", "compactAt", "createdAt", "firstReportAt" FROM `chief_turn_usage`;--> statement-breakpoint
DROP TABLE `chief_turn_usage`;--> statement-breakpoint
ALTER TABLE `__new_chief_turn_usage` RENAME TO `chief_turn_usage`;--> statement-breakpoint
CREATE INDEX `chief_turn_usage_thread_idx` ON `chief_turn_usage` (`threadId`,`createdAt`);--> statement-breakpoint
CREATE INDEX `chief_turn_usage_firstReportAt_idx` ON `chief_turn_usage` (`firstReportAt`);--> statement-breakpoint
CREATE INDEX `chief_turn_usage_account_firstReportAt_idx` ON `chief_turn_usage` (`accountId`,`firstReportAt`);