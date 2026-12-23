ALTER TABLE `project` ADD `repositories` text;--> statement-breakpoint
UPDATE `project`
SET `repositories` = CASE
  WHEN `repoKind` = 'github' AND `githubRepo` IS NOT NULL AND trim(`githubRepo`) != '' THEN
    json_array(json_object('repoKind', 'github', 'githubRepo', `githubRepo`, 'baseBranch', `baseBranch`))
  WHEN `repoKind` = 'local' AND `localPath` IS NOT NULL AND trim(`localPath`) != '' THEN
    json_array(json_object('repoKind', 'local', 'localPath', `localPath`, 'localMachineId', `localMachineId`, 'baseBranch', `baseBranch`))
  ELSE NULL
END
WHERE `repositories` IS NULL AND `repoKind` IN ('github', 'local');
