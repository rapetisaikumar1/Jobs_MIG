-- Permission for the admin portal's global search.
-- Additive only: one permission row and its grants; no tables, columns or other rows change.
INSERT INTO "permissions" ("id", "code", "description") VALUES
    (gen_random_uuid(), 'search.global', 'Use global search (results are limited to what their other permissions allow)')
ON CONFLICT ("code") DO NOTHING;

-- Every existing role keeps the top-bar search it already had (until now it needed no permission).
-- This gives no new access: results only ever include records the role can already open.
-- Administrators can take it away from any editable role in Roles.
INSERT INTO "role_permissions" ("role_id", "permission_id")
SELECT r."id", p."id" FROM "roles" r JOIN "permissions" p ON p."code" = 'search.global'
ON CONFLICT DO NOTHING;
