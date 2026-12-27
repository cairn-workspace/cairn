DELETE FROM `notification` WHERE `type` IN ('no_machine', 'watchdog_flag');--> statement-breakpoint
DROP TABLE `notice_mark`;--> statement-breakpoint
DROP TABLE `push_digest_item`;