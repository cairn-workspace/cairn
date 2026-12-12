ALTER TABLE `session` ADD `projectId` text REFERENCES `project`(`id`) ON DELETE SET NULL;--> statement-breakpoint
UPDATE `session`
SET `projectId` = (
  SELECT `todo`.`projectId`
  FROM `todo`
  WHERE `todo`.`latestBuildId` = `session`.`id`
)
WHERE `session`.`kind` = 'worker'
  AND `session`.`projectId` IS NULL
  AND EXISTS (
    SELECT 1
    FROM `todo`
    WHERE `todo`.`latestBuildId` = `session`.`id`
  );
