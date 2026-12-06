-- Which serialisation an audit event's hash was computed over (ADR-0020).
--
-- Additive, per ORRA §15: one new column with a default, nothing existing is altered and no
-- stored hash is touched. Every existing row takes 1, which is what it is: hashed over its
-- metadata in the key order the application held it in. New rows are written as 2, hashed
-- over metadata with sorted keys, which survives `jsonb` reordering them.
--
-- No backfill, deliberately. A version 1 hash cannot be converted: it is the commitment to
-- what the event said, and replacing it is the edit the chain exists to detect.
ALTER TABLE "AuditEvent" ADD COLUMN "hashVersion" INTEGER NOT NULL DEFAULT 1;
