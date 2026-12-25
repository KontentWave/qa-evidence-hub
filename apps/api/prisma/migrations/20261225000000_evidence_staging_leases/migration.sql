-- P1-07 follow-up (AC08): cross-process staging leases for temporary multipart files.
-- Coordinates Completed/Ready and unfinished retry temp-file creation, active writer protection,
-- and DeletionPending -> Deleted settlement across API instances without long DB transactions.

CREATE TABLE "evidence_staging_leases" (
  "id" UUID NOT NULL,
  "operation_id" UUID NOT NULL,
  "lease_expires_at" TIMESTAMPTZ(6) NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "evidence_staging_leases_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "evidence_staging_leases_operation_id_fkey"
    FOREIGN KEY ("operation_id")
    REFERENCES "evidence_upload_operations" ("id")
    ON DELETE CASCADE
    ON UPDATE RESTRICT
);

CREATE INDEX "evidence_staging_leases_operation_expiry_idx"
  ON "evidence_staging_leases" ("operation_id", "lease_expires_at");
