CREATE TABLE `outside_usage` (
	`machineId` text NOT NULL,
	`tool` text NOT NULL,
	`date` text NOT NULL,
	`model` text NOT NULL,
	`project` text NOT NULL,
	`input` integer NOT NULL,
	`output` integer NOT NULL,
	`cacheRead` integer NOT NULL,
	`cacheWrite` integer NOT NULL,
	PRIMARY KEY(`machineId`, `tool`, `date`, `model`, `project`),
	FOREIGN KEY (`machineId`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `outside_usage_date_idx` ON `outside_usage` (`date`);