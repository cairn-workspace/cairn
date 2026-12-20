DELETE FROM `mcp_connector` WHERE `enabled` = 0;--> statement-breakpoint
DELETE FROM `mcp_connector` WHERE `origin` = 'local' AND `transport` = 'stdio' AND `sourceMachineId` IS NOT NULL AND json_extract(`machineAvailability`, '$."' || `sourceMachineId` || '".available') = 0;--> statement-breakpoint
DELETE FROM `mcp_connector` WHERE `id` IN (SELECT d.`id` FROM `mcp_connector` d JOIN `mcp_connector` k ON k.`teamId` = d.`teamId` AND k.`id` <> d.`id` AND k.`transport` = 'stdio' AND d.`transport` = 'stdio' AND k.`command` IS d.`command` AND k.`args` IS d.`args` AND k.`valuesCipher` IS NULL AND d.`valuesCipher` IS NULL AND ((k.`origin` = 'cairn' AND d.`origin` <> 'cairn') OR ((k.`origin` = 'cairn') = (d.`origin` = 'cairn') AND (k.`createdAt` < d.`createdAt` OR (k.`createdAt` = d.`createdAt` AND k.`id` < d.`id`)))));--> statement-breakpoint
ALTER TABLE `mcp_connector` DROP COLUMN `scope`;--> statement-breakpoint
ALTER TABLE `mcp_connector` DROP COLUMN `projectId`;--> statement-breakpoint
ALTER TABLE `mcp_connector` DROP COLUMN `enabled`;--> statement-breakpoint
ALTER TABLE `mcp_connector` DROP COLUMN `machineIds`;
