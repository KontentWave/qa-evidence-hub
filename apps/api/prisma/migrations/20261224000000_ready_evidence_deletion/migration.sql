-- P1-07: Ready-evidence deletion lifecycle (Completed -> DeletionPending -> Deleted),
-- anti-resurrection trigger checks, and full metadata erasure on Deleted tombstones
-- (including evidence.session_id and evidence_upload_operations content identity).

ALTER TABLE "evidence_upload_operations"
  DROP CONSTRAINT "evidence_upload_operations_state_consistency_check",
  DROP CONSTRAINT "evidence_upload_operations_terminal_consistency_check";

CREATE OR REPLACE FUNCTION "enforce_upload_operation_immutability"()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."owner_id" <> OLD."owner_id" OR NEW."storage_key" <> OLD."storage_key" THEN
    RAISE EXCEPTION 'upload operation owner_id and storage_key are immutable';
  END IF;

  IF NEW."current_generation" < OLD."current_generation" THEN
    RAISE EXCEPTION 'upload operation current_generation cannot decrease';
  END IF;

  IF OLD."evidence_id" IS NOT NULL THEN
    IF NEW."evidence_id" IS DISTINCT FROM OLD."evidence_id"
      OR NEW."project_id" IS DISTINCT FROM OLD."project_id" THEN
      RAISE EXCEPTION 'bound upload operation evidence_id and project_id are immutable';
    END IF;
  END IF;

  IF OLD."validated_sha256" IS NOT NULL AND NEW."status" <> 'Deleted' THEN
    IF NEW."validated_sha256" IS DISTINCT FROM OLD."validated_sha256"
      OR NEW."validated_byte_size" IS DISTINCT FROM OLD."validated_byte_size"
      OR NEW."validated_mime_type" IS DISTINCT FROM OLD."validated_mime_type" THEN
      RAISE EXCEPTION 'bound upload operation content identity is immutable';
    END IF;
  END IF;

  IF OLD."canceled_at" IS NOT NULL AND NEW."canceled_at" IS NULL THEN
    RAISE EXCEPTION 'canceled upload operation cannot be uncanceled';
  END IF;

  IF OLD."status" = 'Completed' AND NEW."status" NOT IN ('Completed', 'DeletionPending') THEN
    RAISE EXCEPTION 'completed upload operation may only transition to DeletionPending';
  END IF;

  IF OLD."status" = 'DeletionPending' AND NEW."status" NOT IN ('DeletionPending', 'Deleted') THEN
    RAISE EXCEPTION 'deletion-pending upload operation may only transition to Deleted';
  END IF;

  IF OLD."status" = 'Deleted' AND NEW."status" <> 'Deleted' THEN
    RAISE EXCEPTION 'deleted upload operation cannot transition out of Deleted';
  END IF;

  RETURN NEW;
END;
$$;

-- Backfill any pre-migration Deleted rows before tightening tombstone checks.
UPDATE "evidence"
SET "session_id" = NULL
WHERE "state" = 'Deleted'
  AND "session_id" IS NOT NULL;

UPDATE "evidence_upload_operations"
SET
  "validated_sha256" = NULL,
  "validated_byte_size" = NULL,
  "validated_mime_type" = NULL,
  "completed_at" = NULL
WHERE "status" = 'Deleted'
  AND (
    "validated_sha256" IS NOT NULL
    OR "validated_byte_size" IS NOT NULL
    OR "validated_mime_type" IS NOT NULL
    OR "completed_at" IS NOT NULL
  );

ALTER TABLE "evidence"
  DROP CONSTRAINT "evidence_lifecycle_tombstone_check",
  ADD CONSTRAINT "evidence_lifecycle_tombstone_check" CHECK (
    (
      "state" <> 'Deleted'
      AND "deleted_at" IS NULL
      AND "title" IS NOT NULL
      AND btrim("title") <> ''
      AND "title" = btrim("title")
      AND "title" !~ '^\s|\s$'
      AND char_length("title") <= 200
    )
    OR (
      "state" = 'Deleted'
      AND "deleted_at" IS NOT NULL
      AND "session_id" IS NULL
      AND "title" IS NULL
      AND "description" IS NULL
      AND "source_label" IS NULL
      AND cardinality("tags") = 0
      AND "captured_at" IS NULL
      AND "sanitized_url" IS NULL
      AND "page_title" IS NULL
      AND "viewport" IS NULL
      AND "tested_browser" IS NULL
      AND "body" IS NULL
      AND "storage_key" IS NULL
      AND "provider_file_id" IS NULL
      AND "original_filename" IS NULL
      AND "mime_type" IS NULL
      AND "byte_size" IS NULL
      AND "sha256" IS NULL
      AND "pixel_width" IS NULL
      AND "pixel_height" IS NULL
    )
  );

ALTER TABLE "evidence_upload_operations"
  ADD CONSTRAINT "evidence_upload_operations_state_consistency_check" CHECK (
    (
      "status" = 'PreReceipt'
      AND "evidence_id" IS NULL
      AND "project_id" IS NULL
      AND "validated_sha256" IS NULL
      AND "validated_byte_size" IS NULL
      AND "validated_mime_type" IS NULL
      AND "reserved_bytes" > 0
      AND "lease_expires_at" IS NOT NULL
      AND "canceled_at" IS NULL
      AND "completed_at" IS NULL
      AND "deleted_at" IS NULL
    )
    OR (
      "status" IN ('Pending', 'Failed', 'Completed', 'DeletionPending')
      AND "evidence_id" IS NOT NULL
      AND "project_id" IS NOT NULL
      AND "validated_sha256" IS NOT NULL
      AND "validated_byte_size" IS NOT NULL
      AND "validated_mime_type" IS NOT NULL
    )
    OR (
      "status" = 'Deleted'
      AND "evidence_id" IS NOT NULL
      AND "project_id" IS NOT NULL
      AND "validated_sha256" IS NULL
      AND "validated_byte_size" IS NULL
      AND "validated_mime_type" IS NULL
    )
  ),
  ADD CONSTRAINT "evidence_upload_operations_terminal_consistency_check" CHECK (
    (
      "status" = 'Completed'
      AND "completed_at" IS NOT NULL
      AND "canceled_at" IS NULL
      AND "deleted_at" IS NULL
      AND "reserved_bytes" = 0
      AND "lease_expires_at" IS NULL
    )
    OR (
      "status" = 'DeletionPending'
      AND "canceled_at" IS NOT NULL
      AND "deleted_at" IS NULL
      AND "lease_expires_at" IS NULL
    )
    OR (
      "status" = 'Deleted'
      AND "canceled_at" IS NOT NULL
      AND "deleted_at" IS NOT NULL
      AND "completed_at" IS NULL
      AND "reserved_bytes" = 0
      AND "lease_expires_at" IS NULL
    )
    OR (
      "status" IN ('PreReceipt', 'Pending', 'Failed')
      AND "canceled_at" IS NULL
      AND "completed_at" IS NULL
      AND "deleted_at" IS NULL
    )
  );

CREATE OR REPLACE FUNCTION "enforce_evidence_tombstone_immutability"()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD."state" = 'DeletionPending' AND NEW."state" NOT IN ('DeletionPending', 'Deleted') THEN
    RAISE EXCEPTION 'deletion-pending evidence may only transition to Deleted'
      USING ERRCODE = '23514';
  END IF;

  IF OLD."state" = 'Deleted' THEN
    IF NEW."state" <> 'Deleted'
      OR NEW."project_id" <> OLD."project_id"
      OR NEW."deleted_at" IS DISTINCT FROM OLD."deleted_at" THEN
      RAISE EXCEPTION 'deleted evidence tombstone cannot be resurrected or altered'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "evidence_tombstone_immutability_trg"
  BEFORE UPDATE ON "evidence"
  FOR EACH ROW
  EXECUTE FUNCTION "enforce_evidence_tombstone_immutability"();

