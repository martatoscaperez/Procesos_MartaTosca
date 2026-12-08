// Preparación idempotente del almacenamiento, independiente de las rutas HTTP.
export async function prepararDatos(conexion) {
  await conexion.query('SELECT email FROM usuarios LIMIT 1');
  await conexion.query('ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS foto_perfil TEXT');
  await conexion.query(`
    CREATE TABLE IF NOT EXISTS public.sesiones (
      id text PRIMARY KEY,
      datos jsonb NOT NULL,
      expira timestamptz NOT NULL
    )
  `);
  await conexion.query('CREATE INDEX IF NOT EXISTS sesiones_expira ON public.sesiones (expira)');
}
