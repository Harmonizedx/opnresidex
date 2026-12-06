-- Self-enrolment: started enrolments and the per-identifier attempt count (ADR-0019).
--
-- Additive, per ORRA §15: two new tables, nothing existing is altered, so a deployment that
-- never enables `enrolment.selfService` is unaffected by them.
--
-- Neither table holds an identifier or a usable reference. `referenceHash` is the SHA-256 of
-- the reference handed to the applicant, and `identifierHash` is keyed with the deployment
-- pepper. `referenceHash` is the primary key so a second completion of the same enrolment
-- deletes nothing and finds nothing.
CREATE TABLE "SelfEnrolmentChallenge" (
    "referenceHash" TEXT NOT NULL,
    "identifierHash" TEXT NOT NULL,
    "countryCode" TEXT NOT NULL,
    "subnationalUnit" TEXT NOT NULL,
    "sourceRef" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SelfEnrolmentChallenge_pkey" PRIMARY KEY ("referenceHash")
);

CREATE INDEX "SelfEnrolmentChallenge_expiresAt_idx" ON "SelfEnrolmentChallenge"("expiresAt");

CREATE TABLE "SelfEnrolmentAttempt" (
    "id" TEXT NOT NULL,
    "identifierHash" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SelfEnrolmentAttempt_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "SelfEnrolmentAttempt_identifierHash_at_idx" ON "SelfEnrolmentAttempt"("identifierHash", "at");

CREATE INDEX "SelfEnrolmentAttempt_at_idx" ON "SelfEnrolmentAttempt"("at");
