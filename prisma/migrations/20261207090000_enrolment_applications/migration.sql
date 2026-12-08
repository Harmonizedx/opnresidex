-- Enrolment applications: what a resident asked for, before an officer decided (ADR-0021).
--
-- Additive, per ORRA §15: one new table, nothing existing is altered, so a deployment that
-- never enables `enrolment.applications` is unaffected by it.
--
-- The table holds the applicant's claims and nothing from the identity source. The
-- identifier is kept only as a keyed hash and the applicant's reference only as its SHA-256.
CREATE TABLE "EnrolmentApplication" (
    "id" TEXT NOT NULL,
    "referenceHash" TEXT NOT NULL,
    "identifierHash" TEXT NOT NULL,
    "countryCode" TEXT NOT NULL,
    "subnationalUnit" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "residenceSince" TEXT,
    "intentToReside" BOOLEAN,
    "residenceMode" TEXT,
    "address" JSONB,
    "contactHash" TEXT,
    "contactCiphertext" TEXT,
    "submittedAt" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "residentId" TEXT,
    "refusalReference" TEXT,
    "history" JSONB NOT NULL,
    "lockToken" TEXT,
    "lockedUntil" TIMESTAMP(3),

    CONSTRAINT "EnrolmentApplication_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "EnrolmentApplication_referenceHash_key" ON "EnrolmentApplication"("referenceHash");

CREATE INDEX "EnrolmentApplication_status_subnationalUnit_submittedAt_idx" ON "EnrolmentApplication"("status", "subnationalUnit", "submittedAt");

CREATE INDEX "EnrolmentApplication_status_expiresAt_idx" ON "EnrolmentApplication"("status", "expiresAt");

CREATE INDEX "EnrolmentApplication_identifierHash_idx" ON "EnrolmentApplication"("identifierHash");
