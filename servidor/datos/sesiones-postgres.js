import session from 'express-session';

export class AlmacenSesionesPostgres extends session.Store {
  constructor(conexion) {
    super();
    this.conexion = conexion;
  }

  get(id, callback) {
    this.conexion.query(
      'SELECT datos FROM public.sesiones WHERE id=$1 AND expira > now()', [id]
    ).then(({ rows }) => callback(null, rows[0]?.datos ?? null), callback);
  }

  set(id, datos, callback) {
    this.conexion.query(
      `INSERT INTO public.sesiones (id, datos, expira) VALUES ($1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET datos=EXCLUDED.datos, expira=EXCLUDED.expira`,
      [id, datos, new Date(datos.cookie.expires)]
    ).then(() => callback(null), callback);
  }

  touch(id, datos, callback) {
    this.conexion.query(
      'UPDATE public.sesiones SET expira=$2 WHERE id=$1 AND expira > now()',
      [id, new Date(datos.cookie.expires)]
    ).then(() => callback(null), callback);
  }

  destroy(id, callback) {
    this.conexion.query('DELETE FROM public.sesiones WHERE id=$1', [id])
      .then(() => callback(null), callback);
  }
}
