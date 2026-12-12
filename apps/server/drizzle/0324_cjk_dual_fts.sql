-- The CJK dual FTS indexes are derived from Markdown memory files. Versions before
-- this migration created them lazily at runtime, so the IF NOT EXISTS forms retain
-- already-populated indexes on upgrade while making the same schema authoritative
-- for a freshly migrated database.
CREATE TABLE IF NOT EXISTS `memory_fts_docmap` (
	`docKey` text PRIMARY KEY NOT NULL,
	`ftsRowId` integer UNIQUE NOT NULL
);
--> statement-breakpoint
CREATE VIRTUAL TABLE IF NOT EXISTS `memory_fts_bigram` USING fts5(
	`title`,
	`content`,
	tokenize='unicode61',
	content='',
	contentless_delete=1
);
--> statement-breakpoint
CREATE VIRTUAL TABLE IF NOT EXISTS `memory_fts_trigram` USING fts5(
	`title`,
	`content`,
	tokenize='trigram',
	detail='none',
	columnsize=0
);
