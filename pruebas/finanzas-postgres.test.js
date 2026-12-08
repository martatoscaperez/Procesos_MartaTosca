import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as esperar } from 'node:timers/promises';
import { crearConexion } from '../servidor/datos/conexion.js';
import { crearRepositorioHogaresPostgres } from '../servidor/datos/datos-hogares.js';
import { crearRepositorioFinanzasPostgres } from '../servidor/datos/datos-finanzas.js';
import { crearServicioHogares } from '../servidor/logica/hogares.js';
import { crearFinanzas } from '../servidor/logica/finanzas.js';

// Tablas reales en un esquema propio: cada operación usa su propia conexión, así que la
// salida del piso y el gasto compiten de verdad por el bloqueo del piso.
async function prepararPiso(t) {
  const conexion = crearConexion();
  const esquema = `prueba_salida_${randomUUID().replaceAll('-', '')}`;
  t.after(async () => {
    await conexion.query(`DROP SCHEMA IF EXISTS ${esquema} CASCADE`);
    await conexion.end();
  });
  await conexion.query(`CREATE SCHEMA ${esquema}`);
  await conexion.query(`CREATE TABLE ${esquema}.usuarios (email TEXT PRIMARY KEY, nombre TEXT NOT NULL, estado TEXT NOT NULL, foto_perfil TEXT)`);
  await conexion.query(`INSERT INTO ${esquema}.usuarios (email,nombre,estado) VALUES
    ('marta@example.com','Marta','activo'), ('ana@example.com','Ana','activo')`);
  const sql = await readFile(new URL('../servidor/datos/migracion-hogares.sql', import.meta.url), 'utf8');
  await conexion.query(sql.replaceAll('public.', `${esquema}.`));
  const traducir = texto => texto.replaceAll('public.', `${esquema}.`);
  const enEsquema = {
    query: (texto, valores) => conexion.query(traducir(texto), valores),
    connect: async () => {
      const cliente = await conexion.connect();
      return { query: (texto, valores) => cliente.query(traducir(texto), valores), release: () => cliente.release() };
    }
  };
  const hogares = crearServicioHogares(crearRepositorioHogaresPostgres(enEsquema));
  const finanzas = crearFinanzas(crearRepositorioFinanzasPostgres(enEsquema), hogares);
  const hogar = await hogares.crear('marta@example.com', 'Piso', randomUUID());
  await hogares.unir('ana@example.com', hogar.invitacion.codigo);
  const { miembros } = await hogares.consultar(hogar.id, 'marta@example.com');
  const gasto = () => finanzas.guardar(hogar.id, 'marta@example.com', {
    id: randomUUID(), nuevo: true, tipo: 'gasto', concepto: 'Compra', importe: '10,00', fecha: '2026-12-07',
    pagador: miembros.find(m => m.nombre === 'Marta').id, reparto: miembros.map(m => ({ id: m.id }))
  });
  // Otra transacción retiene el piso como lo haría una escritura de gastos en curso.
  const bloquear = async () => {
    const cliente = await conexion.connect();
    await cliente.query('BEGIN');
    await cliente.query(`SELECT id FROM ${esquema}.hogares WHERE id=$1 FOR UPDATE`, [hogar.id]);
    return async () => { await cliente.query('COMMIT'); cliente.release(); };
  };
  const esperarEnCola = async cuantas => {
    for (let intento = 0; intento < 200; intento++) {
      const { rows: [fila] } = await conexion.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE $1`, [`%${esquema}.hogares%`]
      );
      if (fila.n >= cuantas) return;
      await esperar(25);
    }
    throw new Error('Las operaciones no llegaron a esperar el bloqueo del piso.');
  };
  const sigueEnElPiso = async () => (await hogares.listar('ana@example.com')).length === 1;
  const movimientos = async () => (await finanzas.consultar(hogar.id, 'marta@example.com')).movimientos;
  return { hogar, finanzas, gasto, bloquear, esperarEnCola, sigueEnElPiso, movimientos };
}

test('PostgreSQL: si la salida del piso llega antes que un gasto concurrente, el gasto ya no puede incluir a quien ha salido', {
  skip: !process.env.DATABASE_URL
}, async t => {
  const { hogar, finanzas, gasto, bloquear, esperarEnCola, sigueEnElPiso, movimientos } = await prepararPiso(t);
  const liberar = await bloquear();
  const salida = finanzas.abandonar(hogar.id, 'ana@example.com');
  await esperarEnCola(1);
  const guardado = gasto();
  await esperarEnCola(2);
  await liberar();
  const [resultadoSalida, resultadoGasto] = await Promise.allSettled([salida, guardado]);
  assert.equal(resultadoSalida.status, 'fulfilled');
  assert.equal(resultadoGasto.status, 'rejected');
  assert.equal(resultadoGasto.reason.status, 400);
  assert.equal(await sigueEnElPiso(), false);
  assert.deepEqual(await movimientos(), []);
});

test('PostgreSQL: si el gasto llega antes que la salida, la salida ve el saldo nuevo y se rechaza', {
  skip: !process.env.DATABASE_URL
}, async t => {
  const { hogar, finanzas, gasto, bloquear, esperarEnCola, sigueEnElPiso, movimientos } = await prepararPiso(t);
  const liberar = await bloquear();
  const guardado = gasto();
  await esperarEnCola(1);
  const salida = finanzas.abandonar(hogar.id, 'ana@example.com');
  await esperarEnCola(2);
  await liberar();
  const [resultadoGasto, resultadoSalida] = await Promise.allSettled([guardado, salida]);
  assert.equal(resultadoGasto.status, 'fulfilled');
  assert.equal(resultadoSalida.status, 'rejected');
  assert.equal(resultadoSalida.reason.status, 409);
  assert.match(resultadoSalida.reason.message, /debes 5,00\s€ a Marta/);
  assert.equal(await sigueEnElPiso(), true);
  assert.equal((await movimientos()).length, 1);
});
