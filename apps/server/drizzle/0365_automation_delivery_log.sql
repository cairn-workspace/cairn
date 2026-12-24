CREATE TABLE `automation_delivery_log` (
	`id` text PRIMARY KEY NOT NULL,
	`teamId` text NOT NULL,
	`projectId` text,
	`scheduleId` text,
	`source` text NOT NULL,
	`topic` text,
	`deliveryId` text NOT NULL,
	`status` text NOT NULL,
	`reason` text,
	`actor` text,
	`repository` text,
	`summary` text,
	`createdAt` integer NOT NULL,
	FOREIGN KEY (`teamId`) REFERENCES `team`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "automation_delivery_log_source" CHECK("automation_delivery_log"."source" in ('github', 'slack', 'wechat', 'linear')),
	CONSTRAINT "automation_delivery_log_status" CHECK("automation_delivery_log"."status" in ('routed', 'unrouted', 'duplicate')),
	CONSTRAINT "automation_delivery_log_reason" CHECK("automation_delivery_log"."reason" is null or "automation_delivery_log"."reason" in ('no_project_route', 'no_trigger_for_source', 'trigger_filters_rejected', 'configuration_unavailable'))
);
--> statement-breakpoint
CREATE INDEX `automation_delivery_log_team_created_idx` ON `automation_delivery_log` (`teamId`,`createdAt`);--> statement-breakpoint
CREATE INDEX `automation_delivery_log_project_created_idx` ON `automation_delivery_log` (`projectId`,`createdAt`);--> statement-breakpoint
CREATE INDEX `automation_delivery_log_status_created_idx` ON `automation_delivery_log` (`status`,`createdAt`);