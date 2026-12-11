-- The address checks begun for an application and still to be asked about (ADR-0025).
--
-- Additive, per ORRA §15: one nullable column, nothing existing is altered. Every existing
-- row reads NULL, which is what it is: no check was begun for it.
--
-- Each entry holds the authority's id and name, the kind of answer it gives, its reference
-- for the check and when the check began. Nothing an authority SAID is kept here.
ALTER TABLE "EnrolmentApplication" ADD COLUMN "addressChecks" JSONB;
