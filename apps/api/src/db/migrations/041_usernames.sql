-- Usuario para iniciar sesión (más corto que el correo). Lo tienen tanto el
-- administrador (clients) como los asesores (client_members). Es único entre
-- AMBAS tablas (el login no sabe de antemano si es administrador o asesor); esa
-- unicidad cruzada la valida la API, aquí cada tabla tiene su índice único.
-- El correo se sigue guardando y también sirve para entrar.
ALTER TABLE clients        ADD COLUMN IF NOT EXISTS username VARCHAR(30);
ALTER TABLE client_members ADD COLUMN IF NOT EXISTS username VARCHAR(30);

-- Usuario inicial = la parte del correo antes de la @ (solo a-z 0-9 . _ -).
-- Si ya existe, se le agrega un número: jose, jose2, jose3…
DO $$
DECLARE
  r     RECORD;
  base  TEXT;
  cand  TEXT;
  n     INT;
BEGIN
  FOR r IN
    SELECT 'c' AS tabla, id, email, created_at FROM clients        WHERE username IS NULL
    UNION ALL
    SELECT 'm' AS tabla, id, email, created_at FROM client_members WHERE username IS NULL
    ORDER BY tabla, created_at, id
  LOOP
    base := left(regexp_replace(lower(split_part(r.email, '@', 1)), '[^a-z0-9._-]', '', 'g'), 26);
    IF base IS NULL OR length(base) < 3 THEN base := 'usuario'; END IF;
    cand := base;
    n := 1;
    WHILE EXISTS (SELECT 1 FROM clients        WHERE lower(username) = cand)
       OR EXISTS (SELECT 1 FROM client_members WHERE lower(username) = cand) LOOP
      n := n + 1;
      cand := base || n;
    END LOOP;
    IF r.tabla = 'c' THEN
      UPDATE clients        SET username = cand WHERE id = r.id;
    ELSE
      UPDATE client_members SET username = cand WHERE id = r.id;
    END IF;
  END LOOP;
END $$;

ALTER TABLE clients        ALTER COLUMN username SET NOT NULL;
ALTER TABLE client_members ALTER COLUMN username SET NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_clients_username        ON clients (lower(username));
CREATE UNIQUE INDEX IF NOT EXISTS uq_client_members_username ON client_members (lower(username));
