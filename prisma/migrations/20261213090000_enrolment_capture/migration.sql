-- Enrolment capture: what a jurisdiction's counter records beside the credential (ADR-0005).
--
-- Additive, per ORRA §15: one new table, nothing existing is altered. No row is written for
-- any resident until a jurisdiction declares attributes or a stored portrait and captures one,
-- so a deployment that declares neither has an empty table.
--
-- Deliberately not columns on "Resident": that row is what the credential, sign-in and the
-- statistics export are built from, and nothing captured here may reach any of them.
CREATE TABLE "EnrolmentCapture" (
    "residentId" TEXT NOT NULL,
    "attributes" JSONB NOT NULL DEFAULT '{}',
    "portrait" TEXT,
    "portraitMime" TEXT,
    "portraitLegalBasisRef" TEXT,
    "portraitCapturedAt" TIMESTAMP(3),
    "portraitCapturedBy" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "updatedBy" TEXT NOT NULL,

    CONSTRAINT "EnrolmentCapture_pkey" PRIMARY KEY ("residentId")
);
