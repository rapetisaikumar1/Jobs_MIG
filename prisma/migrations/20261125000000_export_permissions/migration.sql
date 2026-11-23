-- Export permissions for Jobs, Case Files and Applications, granted to Super Admin only.
-- Additive only: three permission rows and their grants; existing roles are unchanged.
INSERT INTO "permissions" ("id", "code", "description") VALUES
    (gen_random_uuid(), 'job.export', 'Jobs - Export (Excel or CSV)'),
    (gen_random_uuid(), 'case_file.export', 'Case Files - Export (Excel or CSV)'),
    (gen_random_uuid(), 'application.export', 'Applications - Export (Excel or CSV)')
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "role_permissions" ("role_id", "permission_id")
SELECT r."id", p."id" FROM "roles" r JOIN "permissions" p ON p."code" IN ('job.export', 'case_file.export', 'application.export')
WHERE r."key" = 'SUPER_ADMIN'
ON CONFLICT DO NOTHING;
