import test from 'node:test';
import assert from 'node:assert/strict';
import { promisify } from 'node:util';
import { AlmacenSesionesPostgres } from '../servidor/datos/sesiones-postgres.js';

test('otra instancia puede recuperar y cerrar una sesión persistida', async () => {
  const filas = new Map();
  const conexion = {
    async query(sql, [id, datos, expira]) {
      if (sql.startsWith('INSERT')) {
        filas.set(id, { datos: structuredClone(datos), expira });
      } else if (sql.startsWith('DELETE')) {
        filas.delete(id);
      } else {
        const fila = filas.get(id);
        return { rows: fila?.expira > new Date() ? [fila] : [] };
      }
    }
  };
  const primera = new AlmacenSesionesPostgres(conexion);
  const segunda = new AlmacenSesionesPostgres(conexion);
  const datos = {
    usuario: 'marta@example.com',
    cookie: { expires: new Date(Date.now() + 60_000).toISOString() }
  };
  await promisify(primera.set.bind(primera))('sesion', datos);
  const leer = promisify(segunda.get.bind(segunda));
  assert.deepEqual(await leer('sesion'), datos);
  await promisify(segunda.destroy.bind(segunda))('sesion');
  assert.equal(await leer('sesion'), null);
});

test('PostgreSQL conserva una sesión al cambiar de conexión', {
  skip: !process.env.DATABASE_URL
}, async t => {
  const { randomUUID } = await import('node:crypto');
  const { crearConexion } = await import('../servidor/datos/conexion.js');
  const { prepararDatos } = await import('../servidor/datos/preparar-datos.js');
  const esquema = 'prueba_sesiones_' + randomUUID().replaceAll('-', '');
  const origen = crearConexion();
  const destino = crearConexion();
  t.after(async () => {
    try {
      await origen.query(`DROP SCHEMA IF EXISTS ${esquema} CASCADE`);
    } finally {
      await Promise.all([origen.end(), destino.end()]);
    }
  });
  const adaptar = conexion => ({
    query: (sql, valores) => conexion.query(
      sql.replaceAll('public.', esquema + '.').replaceAll(/\busuarios\b/g, esquema + '.usuarios'), valores
    )
  });
  await origen.query(`CREATE SCHEMA ${esquema}`);
  await origen.query(`CREATE TABLE ${esquema}.usuarios (email text)`);
  await prepararDatos(adaptar(origen));
  const primera = new AlmacenSesionesPostgres(adaptar(origen));
  const segunda = new AlmacenSesionesPostgres(adaptar(destino));
  const id = randomUUID();
  const datos = {
    usuario: 'marta@example.com',
    cookie: { expires: new Date(Date.now() + 60_000).toISOString() }
  };
  await promisify(primera.set.bind(primera))(id, datos);
  const leer = promisify(segunda.get.bind(segunda));
  assert.deepEqual(await leer(id), datos);
  await promisify(segunda.touch.bind(segunda))(id, datos);
  await promisify(segunda.destroy.bind(segunda))(id);
  assert.equal(await leer(id), null);
});
