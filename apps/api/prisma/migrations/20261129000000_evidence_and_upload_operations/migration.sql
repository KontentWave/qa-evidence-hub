-- P1-05: Screenshot evidence, same-project optional session composite FK,
-- upload-operation bookkeeping, renewable DB leases, quota reservations,
-- tracked provider attempts, and immutability / tombstone checks.

CREATE TYPE "evidence_kind" AS ENUM ('Screenshot', 'Image', 'Text', 'URL', 'File');
CREATE TYPE "evidence_state" AS ENUM ('Pending', 'Ready', 'Failed', 'DeletionPending', 'Deleted');
CREATE TYPE "upload_operation_status" AS ENUM (
  'PreReceipt',
  'Pending',
  'Failed',
  'Completed',
  'DeletionPending',
  'Deleted'
);
CREATE TYPE "upload_attempt_state" AS ENUM (
  'InFlight',
  'Committed',
  'RejectedNoCommit',
  'Uncertain'
);

CREATE TABLE "evidence" (
  "id" UUID NOT NULL,
  "project_id" UUID NOT NULL,
  "session_id" UUID,
  "kind" "evidence_kind" NOT NULL,
  "state" "evidence_state" NOT NULL,
  "title" VARCHAR(200),
  "description" TEXT,
  "source_label" VARCHAR(200),
  "tags" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "captured_at" TIMESTAMPTZ(6),
  "sanitized_url" VARCHAR(2048),
  "page_title" VARCHAR(200),
  "viewport" VARCHAR(200),
  "tested_browser" VARCHAR(200),
  "body" TEXT,
  "storage_key" VARCHAR(255),
  "provider_file_id" VARCHAR(255),
  "original_filename" VARCHAR(255),
  "mime_type" VARCHAR(100),
  "byte_size" INTEGER,
  "sha256" VARCHAR(64),
  "pixel_width" INTEGER,
  "pixel_height" INTEGER,
  "submitted_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "created_by" UUID NOT NULL,
  "deleted_at" TIMESTAMPTZ(6),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "evidence_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "evidence_project_id_id_key" UNIQUE ("project_id", "id"),
  CONSTRAINT "evidence_project_id_fkey" FOREIGN KEY ("project_id")
    REFERENCES "projects" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "evidence_project_id_session_id_fkey" FOREIGN KEY ("project_id", "session_id")
    REFERENCES "test_sessions" ("project_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "evidence_created_by_fkey" FOREIGN KEY ("created_by")
    REFERENCES "owners" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "evidence_lifecycle_tombstone_check" CHECK (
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
  ),
  CONSTRAINT "evidence_description_trimmed_length_check" CHECK (
    "description" IS NULL
    OR (
      btrim("description") <> ''
      AND "description" !~ '^\s|\s$'
      AND char_length("description") <= 20000
    )
  ),
  CONSTRAINT "evidence_source_label_trimmed_length_check" CHECK (
    "source_label" IS NULL
    OR (
      btrim("source_label") <> ''
      AND "source_label" !~ '^\s|\s$'
      AND char_length("source_label") <= 200
    )
  ),
  CONSTRAINT "evidence_tags_cardinality_check" CHECK (cardinality("tags") <= 20),
  CONSTRAINT "evidence_sanitized_url_policy_check" CHECK (
    "sanitized_url" IS NULL
    OR (
      char_length("sanitized_url") <= 2048
      AND "sanitized_url" ~ '^https?://[^/?#@\s]+/[^\s?#]*$'
    )
  ),
  CONSTRAINT "evidence_page_title_trimmed_length_check" CHECK (
    "page_title" IS NULL
    OR (
      btrim("page_title") <> ''
      AND "page_title" !~ '^\s|\s$'
      AND char_length("page_title") <= 200
    )
  ),
  CONSTRAINT "evidence_viewport_trimmed_length_check" CHECK (
    "viewport" IS NULL
    OR (
      btrim("viewport") <> ''
      AND "viewport" !~ '^\s|\s$'
      AND char_length("viewport") <= 200
    )
  ),
  CONSTRAINT "evidence_tested_browser_trimmed_length_check" CHECK (
    "tested_browser" IS NULL
    OR (
      btrim("tested_browser") <> ''
      AND "tested_browser" !~ '^\s|\s$'
      AND char_length("tested_browser") <= 200
    )
  ),
  CONSTRAINT "evidence_body_trimmed_length_check" CHECK (
    "body" IS NULL
    OR (
      btrim("body") <> ''
      AND "body" !~ '^\s|\s$'
      AND char_length("body") <= 20000
    )
  ),
  CONSTRAINT "evidence_storage_key_opaque_check" CHECK (
    "storage_key" IS NULL
    OR "storage_key" ~ '^evidence/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
  ),
  CONSTRAINT "evidence_original_filename_printable_check" CHECK (
    "original_filename" IS NULL
    OR (
      btrim("original_filename") <> ''
      AND char_length("original_filename") <= 255
      AND "original_filename" !~ '[[:cntrl:]]'
    )
  ),
  CONSTRAINT "evidence_byte_size_bounds_check" CHECK (
    "byte_size" IS NULL
    OR ("byte_size" >= 1 AND "byte_size" <= 10485760)
  ),
  CONSTRAINT "evidence_sha256_hex_check" CHECK (
    "sha256" IS NULL
    OR "sha256" ~ '^[0-9a-f]{64}$'
  ),
  CONSTRAINT "evidence_pixel_bounds_check" CHECK (
    ("pixel_width" IS NULL AND "pixel_height" IS NULL)
    OR (
      "pixel_width" IS NOT NULL
      AND "pixel_height" IS NOT NULL
      AND "pixel_width" >= 1
      AND "pixel_height" >= 1
      AND ("pixel_width"::bigint * "pixel_height"::bigint) <= 25000000
    )
  ),
  CONSTRAINT "evidence_file_backed_ready_check" CHECK (
    NOT ("kind" IN ('Screenshot', 'Image', 'File') AND "state" = 'Ready')
    OR (
      "storage_key" IS NOT NULL
      AND "provider_file_id" IS NOT NULL
      AND "mime_type" IS NOT NULL
      AND "byte_size" IS NOT NULL
      AND "sha256" IS NOT NULL
    )
  )
);

CREATE UNIQUE INDEX "evidence_storage_key_partial_key"
  ON "evidence" ("storage_key")
  WHERE "storage_key" IS NOT NULL;

CREATE INDEX "evidence_project_id_submitted_at_id_idx"
  ON "evidence" ("project_id", "submitted_at" DESC, "id" DESC);

CREATE INDEX "evidence_project_id_session_id_submitted_at_idx"
  ON "evidence" ("project_id", "session_id", "submitted_at" DESC, "id" DESC);

CREATE INDEX "evidence_created_by_state_idx"
  ON "evidence" ("created_by", "state");

CREATE TABLE "evidence_upload_operations" (
  "id" UUID NOT NULL,
  "evidence_id" UUID,
  "owner_id" UUID NOT NULL,
  "project_id" UUID,
  "storage_key" VARCHAR(255) NOT NULL,
  "status" "upload_operation_status" NOT NULL,
  "reserved_bytes" BIGINT NOT NULL,
  "validated_mime_type" VARCHAR(100),
  "validated_byte_size" INTEGER,
  "validated_sha256" VARCHAR(64),
  "current_generation" INTEGER NOT NULL DEFAULT 1,
  "lease_expires_at" TIMESTAMPTZ(6),
  "canceled_at" TIMESTAMPTZ(6),
  "completed_at" TIMESTAMPTZ(6),
  "deleted_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "evidence_upload_operations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "evidence_upload_operations_evidence_id_fkey" FOREIGN KEY ("evidence_id")
    REFERENCES "evidence" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "evidence_upload_operations_owner_id_fkey" FOREIGN KEY ("owner_id")
    REFERENCES "owners" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "evidence_upload_operations_project_id_fkey" FOREIGN KEY ("project_id")
    REFERENCES "projects" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "evidence_upload_operations_storage_key_opaque_check" CHECK (
    "storage_key" ~ '^evidence/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
  ),
  CONSTRAINT "evidence_upload_operations_reserved_bytes_nonnegative_check" CHECK (
    "reserved_bytes" >= 0
  ),
  CONSTRAINT "evidence_upload_operations_validated_size_bounds_check" CHECK (
    "validated_byte_size" IS NULL
    OR ("validated_byte_size" >= 1 AND "validated_byte_size" <= 10485760)
  ),
  CONSTRAINT "evidence_upload_operations_validated_sha256_hex_check" CHECK (
    "validated_sha256" IS NULL
    OR "validated_sha256" ~ '^[0-9a-f]{64}$'
  ),
  CONSTRAINT "evidence_upload_operations_generation_positive_check" CHECK (
    "current_generation" >= 1
  ),
  CONSTRAINT "evidence_upload_operations_state_consistency_check" CHECK (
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
      "status" <> 'PreReceipt'
      AND "evidence_id" IS NOT NULL
      AND "project_id" IS NOT NULL
      AND "validated_sha256" IS NOT NULL
      AND "validated_byte_size" IS NOT NULL
      AND "validated_mime_type" IS NOT NULL
    )
  ),
  CONSTRAINT "evidence_upload_operations_terminal_consistency_check" CHECK (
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
      AND "completed_at" IS NULL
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
  )
);

CREATE UNIQUE INDEX "evidence_upload_operations_evidence_id_key"
  ON "evidence_upload_operations" ("evidence_id");

CREATE UNIQUE INDEX "evidence_upload_operations_storage_key_key"
  ON "evidence_upload_operations" ("storage_key");

CREATE INDEX "evidence_upload_ops_owner_lease_idx"
  ON "evidence_upload_operations" ("owner_id", "lease_expires_at");

CREATE INDEX "evidence_upload_ops_owner_status_idx"
  ON "evidence_upload_operations" ("owner_id", "status");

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

  IF OLD."validated_sha256" IS NOT NULL THEN
    IF NEW."evidence_id" IS DISTINCT FROM OLD."evidence_id"
      OR NEW."project_id" IS DISTINCT FROM OLD."project_id"
      OR NEW."validated_sha256" IS DISTINCT FROM OLD."validated_sha256"
      OR NEW."validated_byte_size" IS DISTINCT FROM OLD."validated_byte_size"
      OR NEW."validated_mime_type" IS DISTINCT FROM OLD."validated_mime_type" THEN
      RAISE EXCEPTION 'bound upload operation content identity is immutable';
    END IF;
  END IF;

  IF OLD."canceled_at" IS NOT NULL AND NEW."canceled_at" IS NULL THEN
    RAISE EXCEPTION 'canceled upload operation cannot be uncanceled';
  END IF;

  IF OLD."status" = 'Completed' AND NEW."status" <> 'Completed' THEN
    RAISE EXCEPTION 'completed upload operation cannot transition out of Completed';
  END IF;

  IF OLD."status" = 'Deleted' AND NEW."status" <> 'Deleted' THEN
    RAISE EXCEPTION 'deleted upload operation cannot transition out of Deleted';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "evidence_upload_operations_immutability_trg"
  BEFORE UPDATE ON "evidence_upload_operations"
  FOR EACH ROW
  EXECUTE FUNCTION "enforce_upload_operation_immutability"();

CREATE TABLE "evidence_upload_attempts" (
  "id" UUID NOT NULL,
  "operation_id" UUID NOT NULL,
  "generation" INTEGER NOT NULL,
  "state" "upload_attempt_state" NOT NULL,
  "started_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "settled_at" TIMESTAMPTZ(6),
  "settle_after" TIMESTAMPTZ(6) NOT NULL,
  "failure_code" VARCHAR(64),

  CONSTRAINT "evidence_upload_attempts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "evidence_upload_attempts_operation_id_fkey" FOREIGN KEY ("operation_id")
    REFERENCES "evidence_upload_operations" ("id") ON DELETE CASCADE ON UPDATE RESTRICT,
  CONSTRAINT "evidence_upload_attempts_generation_positive_check" CHECK ("generation" >= 1),
  CONSTRAINT "evidence_upload_attempts_settlement_check" CHECK (
    ("state" IN ('InFlight', 'Uncertain') AND "settled_at" IS NULL)
    OR ("state" IN ('Committed', 'RejectedNoCommit') AND "settled_at" IS NOT NULL)
  )
);

CREATE UNIQUE INDEX "evidence_upload_attempts_operation_id_generation_key"
  ON "evidence_upload_attempts" ("operation_id", "generation");

CREATE INDEX "evidence_upload_attempts_op_state_idx"
  ON "evidence_upload_attempts" ("operation_id", "state");
