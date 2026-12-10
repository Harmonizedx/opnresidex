-- Who answered for a residence, where an outside address authority did (ADR-0022).
--
-- Additive, per ORRA §15: three nullable columns, nothing existing is altered. Every existing
-- row reads NULL, which is what it is: no authority answered for it.
--
-- `residenceSource` is the authority's name and `residenceRef` its reference for the answer,
-- the "source and verification method" ORCS §4.5 asks of evidence. `residenceCorroboratedBy`
-- is the method of the second piece of evidence when a corroboration rule raised the level.
--
-- No coordinate column exists and none is added: a location capture is forwarded to the
-- authority and kept nowhere.
ALTER TABLE "Resident" ADD COLUMN "residenceSource" TEXT;
ALTER TABLE "Resident" ADD COLUMN "residenceRef" TEXT;
ALTER TABLE "Resident" ADD COLUMN "residenceCorroboratedBy" TEXT;
