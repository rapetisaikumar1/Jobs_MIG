-- Audit Logs: an append-only history of what users do.
-- Additive only: one new table, its protections, three permissions and their grants to Super Admin.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- No foreign keys on purpose: an entry must never change or block anything when the user or
-- record it is about changes. Names and roles are copied as they were at the time.
CREATE TABLE "audit_logs" (
    "id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
    "actor_id" UUID,
    "actor_name" TEXT NOT NULL,
    "actor_email" TEXT,
    "actor_roles" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "module" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "entity_id" TEXT,
    "record_ref" TEXT,
    "record_name" TEXT,
    "description" TEXT NOT NULL,
    "reason" TEXT,
    "changes" JSONB,
    "search_text" TEXT NOT NULL,
    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "audit_logs_status_check" CHECK ("status" IN ('SUCCESS', 'FAILED'))
);
CREATE INDEX "audit_logs_created_at_id_idx" ON "audit_logs"("created_at" DESC, "id" DESC);
CREATE INDEX "audit_logs_actor_id_created_at_idx" ON "audit_logs"("actor_id", "created_at" DESC);
CREATE INDEX "audit_logs_module_created_at_idx" ON "audit_logs"("module", "created_at" DESC);
CREATE INDEX "audit_logs_action_created_at_idx" ON "audit_logs"("action", "created_at" DESC);
CREATE INDEX "audit_logs_status_created_at_idx" ON "audit_logs"("status", "created_at" DESC);
CREATE INDEX "audit_logs_search_text_trgm_idx" ON "audit_logs" USING GIN ("search_text" gin_trgm_ops);

-- Append-only: refused for every database user, including the application's own connection.
-- (Only deliberate DDL by the table's owner, which the application never runs, could lift this.)
CREATE FUNCTION "mig_audit_logs_read_only"() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only (% refused)', TG_OP USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER "audit_logs_no_change" BEFORE UPDATE OR DELETE ON "audit_logs"
    FOR EACH ROW EXECUTE FUNCTION "mig_audit_logs_read_only"();
CREATE TRIGGER "audit_logs_no_truncate" BEFORE TRUNCATE ON "audit_logs"
    FOR EACH STATEMENT EXECUTE FUNCTION "mig_audit_logs_read_only"();

-- ALWAYS: also when session_replication_role would skip ordinary triggers.
ALTER TABLE "audit_logs" ENABLE ALWAYS TRIGGER "audit_logs_no_change";
ALTER TABLE "audit_logs" ENABLE ALWAYS TRIGGER "audit_logs_no_truncate";

-- No Data API access at all: RLS on with no policies, and no grants (service_role skips RLS, so
-- its grants go too). The application reads and writes through its own database connection.
ALTER TABLE "audit_logs" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON "audit_logs" FROM PUBLIC;
REVOKE ALL ON FUNCTION "mig_audit_logs_read_only"() FROM PUBLIC;
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON "audit_logs" FROM %I', r);
      EXECUTE format('REVOKE ALL ON FUNCTION "mig_audit_logs_read_only"() FROM %I', r);
    END IF;
  END LOOP;
END $$;

-- Permissions, granted to Super Admin only; give them to other roles in Admin -> Roles.
INSERT INTO "permissions" ("id", "code", "description") VALUES
    (gen_random_uuid(), 'audit_log.view_all', 'View the audit logs of everyone'),
    (gen_random_uuid(), 'audit_log.view_own', 'View the audit logs of their own activity'),
    (gen_random_uuid(), 'audit_log.export', 'Export the audit logs they can view to CSV')
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "role_permissions" ("role_id", "permission_id")
SELECT r."id", p."id" FROM "roles" r JOIN "permissions" p ON p."code" IN ('audit_log.view_all', 'audit_log.view_own', 'audit_log.export')
WHERE r."key" = 'SUPER_ADMIN'
ON CONFLICT DO NOTHING;
