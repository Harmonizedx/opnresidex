-- A referral for an applicant with no foundational identifier (ADR-0016).
--
-- Additive, per ORRA §15: four nullable columns and two indexes, nothing existing is altered.
-- Every existing row reads NULL in all four, which is what it is: no refusal recorded before
-- this was a referral.
--
-- "retainedEvidence" holds the residence evidence the applicant brought, against the refusal
-- reference alone. Nothing that identifies the person is in it. It is set to NULL when an
-- enrolment is completed from the referral and when "evidenceExpiresAt" passes.
ALTER TABLE "ResidencyRefusal" ADD COLUMN "referralEnrolmentPath" TEXT;
ALTER TABLE "ResidencyRefusal" ADD COLUMN "retainedEvidence" JSONB;
ALTER TABLE "ResidencyRefusal" ADD COLUMN "evidenceExpiresAt" TIMESTAMP(3);
ALTER TABLE "ResidencyRefusal" ADD COLUMN "referralCompletedAt" TIMESTAMP(3);

-- The referral count is read by reason and unit; the sweep is read by date.
CREATE INDEX "ResidencyRefusal_reason_countryCode_subnationalUnit_idx" ON "ResidencyRefusal"("reason", "countryCode", "subnationalUnit");
CREATE INDEX "ResidencyRefusal_evidenceExpiresAt_idx" ON "ResidencyRefusal"("evidenceExpiresAt");
