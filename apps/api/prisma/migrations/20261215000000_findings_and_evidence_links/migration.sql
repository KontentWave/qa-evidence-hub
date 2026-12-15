-- P1-06: Open findings with a copied origin-session snapshot, an append-only
-- creation event, and reusable same-project evidence links.
-- Only the finding link target exists in this slice; observation/retest targets
-- and the num_nonnulls CHECK are added by P1-08/P1-09.

CREATE TYPE "finding_severity" AS ENUM ('Critical', 'High', 'Medium', 'Low');
CREATE TYPE "finding_status" AS ENUM ('Open');
CREATE TYPE "finding_event_type" AS ENUM ('Created');

CREATE TABLE "findings" (
  "id" UUID NOT NULL,
  "project_id" UUID NOT NULL,
  "origin_session_id" UUID NOT NULL,
  "title" VARCHAR(200) NOT NULL,
  "description" TEXT NOT NULL,
  "severity" "finding_severity" NOT NULL,
  "steps" TEXT NOT NULL,
  "expected_result" TEXT NOT NULL,
  "actual_result" TEXT NOT NULL,
  "status" "finding_status" NOT NULL DEFAULT 'Open',
  "origin_environment" VARCHAR(200),
  "origin_device" VARCHAR(200),
  "origin_os" VARCHAR(200),
  "origin_browser" VARCHAR(200),
  "origin_build_version" VARCHAR(200),
  "created_by" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "findings_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "findings_project_id_id_key" UNIQUE ("project_id", "id"),
  CONSTRAINT "findings_project_id_fkey" FOREIGN KEY ("project_id")
    REFERENCES "projects" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "findings_project_id_origin_session_id_fkey" FOREIGN KEY ("project_id", "origin_session_id")
    REFERENCES "test_sessions" ("project_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "findings_created_by_fkey" FOREIGN KEY ("created_by")
    REFERENCES "owners" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "findings_title_trimmed_length_check" CHECK (
    btrim("title") <> '' AND "title" !~ '^\s|\s$' AND char_length("title") <= 200
  ),
  CONSTRAINT "findings_description_trimmed_length_check" CHECK (
    btrim("description") <> '' AND "description" !~ '^\s|\s$' AND char_length("description") <= 20000
  ),
  CONSTRAINT "findings_steps_trimmed_length_check" CHECK (
    btrim("steps") <> '' AND "steps" !~ '^\s|\s$' AND char_length("steps") <= 20000
  ),
  CONSTRAINT "findings_expected_result_trimmed_length_check" CHECK (
    btrim("expected_result") <> ''
    AND "expected_result" !~ '^\s|\s$'
    AND char_length("expected_result") <= 20000
  ),
  CONSTRAINT "findings_actual_result_trimmed_length_check" CHECK (
    btrim("actual_result") <> ''
    AND "actual_result" !~ '^\s|\s$'
    AND char_length("actual_result") <= 20000
  ),
  CONSTRAINT "findings_origin_context_length_check" CHECK (
    ("origin_environment" IS NULL OR char_length("origin_environment") <= 200)
    AND ("origin_device" IS NULL OR char_length("origin_device") <= 200)
    AND ("origin_os" IS NULL OR char_length("origin_os") <= 200)
    AND ("origin_browser" IS NULL OR char_length("origin_browser") <= 200)
    AND ("origin_build_version" IS NULL OR char_length("origin_build_version") <= 200)
  )
);

CREATE INDEX "findings_project_id_created_at_id_idx"
  ON "findings" ("project_id", "created_at" DESC, "id" DESC);

CREATE INDEX "findings_project_id_origin_session_id_idx"
  ON "findings" ("project_id", "origin_session_id");

-- The origin project, origin session and copied session context are fixed at creation.
CREATE OR REPLACE FUNCTION "enforce_finding_origin_immutability"()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."project_id" <> OLD."project_id"
    OR NEW."origin_session_id" <> OLD."origin_session_id"
    OR NEW."created_by" <> OLD."created_by"
    OR NEW."created_at" <> OLD."created_at"
    OR NEW."origin_environment" IS DISTINCT FROM OLD."origin_environment"
    OR NEW."origin_device" IS DISTINCT FROM OLD."origin_device"
    OR NEW."origin_os" IS DISTINCT FROM OLD."origin_os"
    OR NEW."origin_browser" IS DISTINCT FROM OLD."origin_browser"
    OR NEW."origin_build_version" IS DISTINCT FROM OLD."origin_build_version" THEN
    RAISE EXCEPTION 'finding origin project, session and context snapshot are immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "findings_origin_immutability_trg"
  BEFORE UPDATE ON "findings"
  FOR EACH ROW
  EXECUTE FUNCTION "enforce_finding_origin_immutability"();

CREATE TABLE "finding_events" (
  "id" UUID NOT NULL,
  "finding_id" UUID NOT NULL,
  "actor_id" UUID NOT NULL,
  "event_type" "finding_event_type" NOT NULL,
  "occurred_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "finding_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "finding_events_finding_id_fkey" FOREIGN KEY ("finding_id")
    REFERENCES "findings" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "finding_events_actor_id_fkey" FOREIGN KEY ("actor_id")
    REFERENCES "owners" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE UNIQUE INDEX "finding_events_one_created_per_finding_key"
  ON "finding_events" ("finding_id")
  WHERE "event_type" = 'Created';

CREATE INDEX "finding_events_finding_id_occurred_at_idx"
  ON "finding_events" ("finding_id", "occurred_at", "id");

CREATE OR REPLACE FUNCTION "reject_finding_event_mutation"()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'finding events are append-only'
    USING ERRCODE = 'check_violation';
END;
$$;

CREATE TRIGGER "finding_events_append_only_trg"
  BEFORE UPDATE OR DELETE ON "finding_events"
  FOR EACH ROW
  EXECUTE FUNCTION "reject_finding_event_mutation"();

CREATE TABLE "evidence_links" (
  "id" UUID NOT NULL,
  "project_id" UUID NOT NULL,
  "evidence_id" UUID NOT NULL,
  "finding_id" UUID NOT NULL,
  "created_by" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "evidence_links_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "evidence_links_project_id_evidence_id_fkey" FOREIGN KEY ("project_id", "evidence_id")
    REFERENCES "evidence" ("project_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "evidence_links_project_id_finding_id_fkey" FOREIGN KEY ("project_id", "finding_id")
    REFERENCES "findings" ("project_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "evidence_links_created_by_fkey" FOREIGN KEY ("created_by")
    REFERENCES "owners" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "evidence_links_finding_id_evidence_id_key" UNIQUE ("finding_id", "evidence_id")
);

CREATE INDEX "evidence_links_project_id_evidence_id_idx"
  ON "evidence_links" ("project_id", "evidence_id");

-- Only Ready evidence may receive a new link. The evidence row is locked FOR SHARE so a
-- concurrent transition away from Ready (for example a later deletion) either waits for
-- this insert to commit or is observed here; existing links never block later tombstones.
-- An insert of an already-linked pair is left to ON CONFLICT so repeated requests stay no-ops.
-- Project consistency stays with the composite foreign keys.
CREATE OR REPLACE FUNCTION "enforce_evidence_link_ready_on_insert"()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  current_state "evidence_state";
BEGIN
  IF EXISTS (
    SELECT 1 FROM "evidence_links"
    WHERE "finding_id" = NEW."finding_id" AND "evidence_id" = NEW."evidence_id"
  ) THEN
    RETURN NEW;
  END IF;

  SELECT "state" INTO current_state
  FROM "evidence"
  WHERE "id" = NEW."evidence_id"
  FOR SHARE;

  -- Missing or other-project evidence is rejected by the composite foreign key.
  IF FOUND AND current_state <> 'Ready' THEN
    RAISE EXCEPTION 'only Ready same-project evidence can receive a new link'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "evidence_links_ready_on_insert_trg"
  BEFORE INSERT ON "evidence_links"
  FOR EACH ROW
  EXECUTE FUNCTION "enforce_evidence_link_ready_on_insert"();

CREATE OR REPLACE FUNCTION "reject_evidence_link_update"()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'evidence links are immutable'
    USING ERRCODE = 'check_violation';
END;
$$;

CREATE TRIGGER "evidence_links_immutable_trg"
  BEFORE UPDATE ON "evidence_links"
  FOR EACH ROW
  EXECUTE FUNCTION "reject_evidence_link_update"();
