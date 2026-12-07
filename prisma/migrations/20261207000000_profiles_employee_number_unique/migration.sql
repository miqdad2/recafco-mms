-- Employee ID sign-in: one login account per Employee ID.
--
-- profiles.employee_number is the Employee ID of a login account. It becomes
-- unique in its normal form (spaces removed, upper case; hyphens kept), for
-- non-deleted profiles with a value. The application uses the same expression
-- (lib/auth/login-identifier.ts normalizeEmployeeId) to save and to sign in.
--
-- Additive only: one index, no column and no row is changed. Existing values
-- are not rewritten. If two profiles already share an Employee ID, this stops
-- with their IDs listed, and nothing is changed; an administrator fixes those
-- accounts first.

DO $$
DECLARE
  duplicates text;
BEGIN
  SELECT string_agg(employee_id || ' (' || accounts || ' profiles)', ', ' ORDER BY employee_id)
    INTO duplicates
    FROM (
      SELECT upper(regexp_replace(btrim(employee_number), '\s+', '', 'g')) AS employee_id, count(*) AS accounts
        FROM profiles
       WHERE coalesce(btrim(employee_number), '') <> ''
         AND deleted_at IS NULL
       GROUP BY 1
      HAVING count(*) > 1
    ) d;
  IF duplicates IS NOT NULL THEN
    RAISE EXCEPTION 'Duplicate Employee IDs must be corrected before this migration: %', duplicates;
  END IF;
END $$;

CREATE UNIQUE INDEX profiles_employee_number_normalized_key
  ON profiles ((upper(regexp_replace(btrim(employee_number), '\s+', '', 'g'))))
  WHERE btrim(employee_number) <> '' AND deleted_at IS NULL;
