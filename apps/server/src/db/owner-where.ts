import { and, eq } from 'drizzle-orm';
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core';

export interface TeamUserOwner {
  teamId: string;
  userId: string;
}

export interface TeamUserOwnedTable {
  teamId: SQLiteColumn;
  userId: SQLiteColumn;
}

export function teamUserWhere(table: TeamUserOwnedTable, owner: TeamUserOwner) {
  return and(eq(table.teamId, owner.teamId), eq(table.userId, owner.userId));
}
