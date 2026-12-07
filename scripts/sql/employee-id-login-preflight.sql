-- Employee ID sign-in preflight (READ-ONLY). Run on a database BEFORE applying
-- migration 20261207000000_profiles_employee_number_unique.
-- Queries 1-3 must return 0 rows. Query 4 is informational: those values still
-- sign in and are NOT rewritten; an administrator may correct them in Admin -> Users.
-- psql -h <host> -U <user> -d <db> -f scripts/sql/employee-id-login-preflight.sql

\echo '-- 1. duplicate Employee IDs (must be 0 rows)'
SELECT upper(regexp_replace(btrim(employee_number), '\s+', '', 'g')) AS employee_id, count(*)
FROM profiles WHERE coalesce(btrim(employee_number), '') <> '' AND deleted_at IS NULL
GROUP BY 1 HAVING count(*) > 1;
\echo '-- 2. Employee ID equal to ANOTHER account''s email short name (should be 0 rows)'
SELECT p.id AS profile_id, p.full_name, p.employee_number, au.email AS other_account
FROM profiles p
JOIN auth_users au ON au.deleted_at IS NULL AND au.profile_id <> p.id
JOIN profiles op ON op.id = au.profile_id AND op.deleted_at IS NULL
WHERE p.deleted_at IS NULL AND coalesce(btrim(p.employee_number), '') <> ''
  AND split_part(lower(au.email), '@', 1) = lower(upper(regexp_replace(btrim(p.employee_number), '\s+', '', 'g')));
\echo '-- 3. two accounts sharing an email short name (already ambiguous today; should be 0 rows)'
SELECT split_part(lower(au.email), '@', 1) AS short_name, count(*), string_agg(au.email, ', ')
FROM auth_users au JOIN profiles p ON p.id = au.profile_id AND p.deleted_at IS NULL
WHERE au.deleted_at IS NULL GROUP BY 1 HAVING count(*) > 1;
\echo '-- 4. stored Employee IDs that are not in normal form or would fail the new format check (informational, NOT rewritten)'
SELECT id, full_name, employee_number FROM profiles
WHERE deleted_at IS NULL AND coalesce(btrim(employee_number), '') <> ''
  AND (employee_number <> upper(regexp_replace(btrim(employee_number), '\s+', '', 'g'))
       OR upper(regexp_replace(btrim(employee_number), '\s+', '', 'g')) !~ '^[A-Z0-9][A-Z0-9._/-]*$'
       OR length(upper(regexp_replace(btrim(employee_number), '\s+', '', 'g'))) > 40);
\echo '-- 5. summary'
SELECT count(*) FILTER (WHERE coalesce(btrim(employee_number), '') <> '') AS profiles_with_employee_id, count(*) AS active_profiles
FROM profiles WHERE deleted_at IS NULL;
\echo '-- 6. accounts still waiting for a first/forced password change (informational)'
\echo '--    They sign in with their current temporary password (often "123") and must'
\echo '--    change it first. Hand them over promptly: an unused 123 account can be'
\echo '--    signed into by anyone who knows the convention.'
SELECT p.full_name, au.email, au.temporary_password_set_at, au.last_login_at
FROM auth_users au JOIN profiles p ON p.id = au.profile_id
WHERE au.must_reset_password AND au.deleted_at IS NULL AND p.deleted_at IS NULL
ORDER BY au.temporary_password_set_at NULLS FIRST;
