PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_outside_usage` (
	`machineId` text NOT NULL,
	`tool` text NOT NULL,
	`provider` text DEFAULT '' NOT NULL,
	`date` text NOT NULL,
	`model` text NOT NULL,
	`project` text NOT NULL,
	`input` integer NOT NULL,
	`output` integer NOT NULL,
	`cacheRead` integer NOT NULL,
	`cacheWrite` integer NOT NULL,
	`reportedAt` integer DEFAULT 0 NOT NULL,
	`costUsd` real,
	`thinking` integer,
	`cacheWrite5m` integer,
	`cacheWrite1h` integer,
	`speed` text,
	`serviceTier` text,
	`originKey` text DEFAULT '' NOT NULL,
	`hours` text,
	PRIMARY KEY(`machineId`, `tool`, `provider`, `date`, `model`, `project`, `originKey`),
	FOREIGN KEY (`machineId`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_outside_usage`("machineId", "tool", "provider", "date", "model", "project", "input", "output", "cacheRead", "cacheWrite", "reportedAt", "costUsd", "thinking", "cacheWrite5m", "cacheWrite1h", "speed", "serviceTier") SELECT "machineId", "tool", "provider", "date", "model", "project", "input", "output", "cacheRead", "cacheWrite", "reportedAt", "costUsd", "thinking", "cacheWrite5m", "cacheWrite1h", "speed", "serviceTier" FROM `outside_usage`;--> statement-breakpoint
DROP TABLE `outside_usage`;--> statement-breakpoint
ALTER TABLE `__new_outside_usage` RENAME TO `outside_usage`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `outside_usage_date_idx` ON `outside_usage` (`date`);