PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_outside_usage` (
	`machineId` text NOT NULL,
	`tool` text NOT NULL,
	`provider` text NOT NULL,
	`date` text NOT NULL,
	`model` text NOT NULL,
	`project` text NOT NULL,
	`input` integer NOT NULL,
	`output` integer NOT NULL,
	`cacheRead` integer NOT NULL,
	`cacheWrite` integer NOT NULL,
	PRIMARY KEY(`machineId`, `tool`, `provider`, `date`, `model`, `project`),
	FOREIGN KEY (`machineId`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_outside_usage`("machineId", "tool", "provider", "date", "model", "project", "input", "output", "cacheRead", "cacheWrite") SELECT "machineId", "tool", CASE "tool" WHEN 'claude' THEN 'claude-code' ELSE "tool" END, "date", "model", "project", "input", "output", "cacheRead", "cacheWrite" FROM `outside_usage`;--> statement-breakpoint
DROP TABLE `outside_usage`;--> statement-breakpoint
ALTER TABLE `__new_outside_usage` RENAME TO `outside_usage`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `outside_usage_date_idx` ON `outside_usage` (`date`);