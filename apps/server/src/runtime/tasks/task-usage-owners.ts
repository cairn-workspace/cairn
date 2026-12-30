import { sql } from 'drizzle-orm';

export const TASK_USAGE_OWNERS = sql.raw(
  `(SELECT id AS ownerId, todoId AS todoId FROM build
    UNION
    SELECT latestBuildId AS ownerId, id AS todoId FROM todo WHERE latestBuildId IS NOT NULL)`,
);
