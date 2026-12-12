UPDATE `provider`
SET `apiKeyCipher` = (
  SELECT a.`tokenCipher`
  FROM `antigravity_subscription` a
  WHERE a.`teamId` = `provider`.`teamId`
    AND a.`tokenCipher` IS NOT NULL
    AND trim(a.`tokenCipher`) != ''
    AND a.`tokenCipher` NOT LIKE 'oauth-personal:%'
  ORDER BY CASE WHEN a.`enabledAt` IS NOT NULL THEN 1 ELSE 0 END DESC, a.`createdAt` DESC
  LIMIT 1
)
WHERE `provider`.`providerId` = 'google'
  AND `provider`.`apiKeyCipher` IS NULL
  AND EXISTS (
    SELECT 1
    FROM `antigravity_subscription` a
    WHERE a.`teamId` = `provider`.`teamId`
      AND a.`tokenCipher` IS NOT NULL
      AND trim(a.`tokenCipher`) != ''
      AND a.`tokenCipher` NOT LIKE 'oauth-personal:%'
  );--> statement-breakpoint
INSERT INTO `provider` (
  `id`,
  `teamId`,
  `kind`,
  `providerId`,
  `label`,
  `accountName`,
  `baseUrl`,
  `api`,
  `authHeader`,
  `compat`,
  `models`,
  `apiKeyCipher`,
  `createdBy`,
  `createdAt`,
  `updatedAt`
)
SELECT
  's126-google-' || src.`id`,
  src.`teamId`,
  'custom',
  'google',
  src.`label`,
  src.`accountName`,
  'https://generativelanguage.googleapis.com/v1beta',
  'google-generative-ai',
  0,
  '{"supportsDeveloperRole":false}',
  COALESCE(src.`models`, '[]'),
  src.`tokenCipher`,
  COALESCE((SELECT u.`id` FROM `user` u ORDER BY u.`rowid` ASC LIMIT 1), 'migration:s126'),
  src.`createdAt`,
  src.`createdAt`
FROM (
  SELECT
    a.*,
    ROW_NUMBER() OVER (
      PARTITION BY a.`teamId`
      ORDER BY CASE WHEN a.`enabledAt` IS NOT NULL THEN 1 ELSE 0 END DESC, a.`createdAt` DESC
    ) AS rn
  FROM `antigravity_subscription` a
  WHERE a.`tokenCipher` IS NOT NULL
    AND trim(a.`tokenCipher`) != ''
    AND a.`tokenCipher` NOT LIKE 'oauth-personal:%'
) src
WHERE src.rn = 1
  AND NOT EXISTS (
    SELECT 1
    FROM `provider` p
    WHERE p.`teamId` = src.`teamId`
      AND p.`providerId` = 'google'
  );--> statement-breakpoint
UPDATE `provider`
SET `apiKeyCipher` = (
  SELECT d.`tokenCipher`
  FROM `devin_subscription` d
  WHERE d.`teamId` = `provider`.`teamId`
    AND d.`tokenCipher` IS NOT NULL
    AND trim(d.`tokenCipher`) != ''
  ORDER BY CASE WHEN d.`enabledAt` IS NOT NULL THEN 1 ELSE 0 END DESC, d.`createdAt` DESC
  LIMIT 1
)
WHERE `provider`.`providerId` = 'devin'
  AND `provider`.`apiKeyCipher` IS NULL
  AND EXISTS (
    SELECT 1
    FROM `devin_subscription` d
    WHERE d.`teamId` = `provider`.`teamId`
      AND d.`tokenCipher` IS NOT NULL
      AND trim(d.`tokenCipher`) != ''
  );--> statement-breakpoint
INSERT INTO `provider` (
  `id`,
  `teamId`,
  `kind`,
  `providerId`,
  `label`,
  `accountName`,
  `baseUrl`,
  `api`,
  `authHeader`,
  `compat`,
  `models`,
  `apiKeyCipher`,
  `createdBy`,
  `createdAt`,
  `updatedAt`
)
SELECT
  's126-devin-' || src.`id`,
  src.`teamId`,
  'custom',
  'devin',
  src.`label`,
  src.`accountName`,
  'https://api.cognition.ai/v1',
  'openai-completions',
  1,
  '{"supportsDeveloperRole":false}',
  COALESCE(src.`models`, '[]'),
  src.`tokenCipher`,
  COALESCE((SELECT u.`id` FROM `user` u ORDER BY u.`rowid` ASC LIMIT 1), 'migration:s126'),
  src.`createdAt`,
  src.`createdAt`
FROM (
  SELECT
    d.*,
    ROW_NUMBER() OVER (
      PARTITION BY d.`teamId`
      ORDER BY CASE WHEN d.`enabledAt` IS NOT NULL THEN 1 ELSE 0 END DESC, d.`createdAt` DESC
    ) AS rn
  FROM `devin_subscription` d
  WHERE d.`tokenCipher` IS NOT NULL
    AND trim(d.`tokenCipher`) != ''
) src
WHERE src.rn = 1
  AND NOT EXISTS (
    SELECT 1
    FROM `provider` p
    WHERE p.`teamId` = src.`teamId`
      AND p.`providerId` = 'devin'
  );--> statement-breakpoint
DROP TABLE IF EXISTS `claude_subscription`;--> statement-breakpoint
DROP TABLE IF EXISTS `devin_subscription`;--> statement-breakpoint
DROP TABLE IF EXISTS `antigravity_subscription`;
