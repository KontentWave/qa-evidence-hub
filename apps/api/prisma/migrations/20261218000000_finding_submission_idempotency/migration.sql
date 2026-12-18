-- P1-06 follow-up: idempotent finding creation per authenticated owner and submission ID.
-- Existing findings rows (created before submissionId existed) retain NULL submission metadata.

ALTER TABLE "findings"
  ADD COLUMN "submission_id" UUID,
  ADD COLUMN "submission_fingerprint" VARCHAR(64),
  ADD CONSTRAINT "findings_created_by_submission_id_key" UNIQUE ("created_by", "submission_id"),
  ADD CONSTRAINT "findings_submission_metadata_paired_check" CHECK (
    ("submission_id" IS NULL) = ("submission_fingerprint" IS NULL)
  ),
  ADD CONSTRAINT "findings_submission_fingerprint_sha256_check" CHECK (
    "submission_fingerprint" IS NULL OR "submission_fingerprint" ~ '^[0-9a-f]{64}$'
  );

CREATE OR REPLACE FUNCTION "enforce_finding_origin_immutability"()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."project_id" <> OLD."project_id"
    OR NEW."origin_session_id" <> OLD."origin_session_id"
    OR NEW."created_by" <> OLD."created_by"
    OR NEW."created_at" <> OLD."created_at"
    OR NEW."submission_id" IS DISTINCT FROM OLD."submission_id"
    OR NEW."submission_fingerprint" IS DISTINCT FROM OLD."submission_fingerprint"
    OR NEW."origin_environment" IS DISTINCT FROM OLD."origin_environment"
    OR NEW."origin_device" IS DISTINCT FROM OLD."origin_device"
    OR NEW."origin_os" IS DISTINCT FROM OLD."origin_os"
    OR NEW."origin_browser" IS DISTINCT FROM OLD."origin_browser"
    OR NEW."origin_build_version" IS DISTINCT FROM OLD."origin_build_version" THEN
    RAISE EXCEPTION 'finding origin project, session, submission identity and context snapshot are immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
