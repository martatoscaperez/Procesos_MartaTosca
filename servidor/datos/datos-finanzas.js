// Ejecuta una operación sobre los movimientos de un piso de forma atómica.
// La validación y los cálculos los aporta el servicio, no este repositorio.
export function crearRepositorioFinanzasMemoria() {
  const memoria = new Map();
  const pendientes = new Map();
  return {
    async operar(id, accion, guardar = true) {
      const anterior = pendientes.get(id) ?? Promise.resolve();
      const operacion = anterior.then(async () => {
        const registros = structuredClone(memoria.get(id) ?? []);
        const resultado = await accion(registros);
        if (guardar) memoria.set(id, registros);
        return resultado;
      });
      const fin = operacion.catch(() => {});
      pendientes.set(id, fin);
      try {
        return await operacion;
      } finally {
        if (pendientes.get(id) === fin) pendientes.delete(id);
      }
    }
  };
}

export function crearRepositorioFinanzasPostgres(conexion) {
  // Con el piso bloqueado lee los movimientos y los miembros vigentes, de modo que una salida
  // del piso no puede terminar a mitad de la operación.
  async function ejecutar(cliente, id, accion, guardar) {
    await cliente.query('SELECT id FROM public.hogares WHERE id=$1 FOR UPDATE', [id]);
    const { rows } = await cliente.query('SELECT datos FROM public.movimientos_hogar WHERE hogar_id=$1 ORDER BY creado_en,id', [id]);
    const { rows: miembros } = await cliente.query(
      `SELECT m.id FROM public.membresias_hogar m JOIN public.usuarios u ON u.email=m.usuario_email
       WHERE m.hogar_id=$1 AND u.estado='activo'`, [id]
    );
    const registros = rows.map(fila => fila.datos);
    const resultado = await accion(registros, {
      miembros: new Set(miembros.map(m => m.id)),
      async productosCompra(lista) {
        const { rows: [fila] } = await cliente.query(
          'SELECT productos FROM public.listas_compra WHERE hogar_id=$1 AND id=$2 FOR UPDATE',
          [id, lista]
        );
        return fila?.productos ?? [];
      }
    });
    if (guardar) {
      await cliente.query('DELETE FROM public.movimientos_hogar WHERE hogar_id=$1', [id]);
      for (const registro of registros) {
        await cliente.query('INSERT INTO public.movimientos_hogar (id,hogar_id,datos) VALUES ($1,$2,$3)', [registro.id, id, registro]);
      }
    }
    return resultado;
  }
  return {
    // Si se recibe una transacción ya abierta (por ejemplo, la de abandonar el piso), se trabaja dentro de ella.
    async operar(id, accion, guardar = true, transaccion) {
      if (transaccion) return ejecutar(transaccion, id, accion, guardar);
      const cliente = await conexion.connect();
      try {
        await cliente.query('BEGIN');
        const resultado = await ejecutar(cliente, id, accion, guardar);
        await cliente.query('COMMIT');
        return resultado;
      } catch (error) {
        await cliente.query('ROLLBACK');
        throw error;
      } finally { cliente.release(); }
    }
  };
}
