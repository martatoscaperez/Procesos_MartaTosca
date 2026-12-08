import { randomUUID } from 'node:crypto';
import { ErrorHogar } from '../compartido/errores.js';
export function centimos(valor, permitirCero = false) {
  if(typeof valor !== 'string' || !/^\d{1,7}([.,]\d{1,2})?$/.test(valor)) throw new ErrorHogar('Escribe un importe válido con hasta dos decimales.',400);
  const [entero, decimal='']=valor.replace(',','.').split('.');
  const total=Number(entero)*100+Number(decimal.padEnd(2,'0'));
  if(total<0 || (!permitirCero && total===0)) throw new ErrorHogar('El importe debe ser mayor que cero.',400);
  return total;
}
export function saldos(registros) {
  const neto=new Map(), nombres=new Map();
  const sumar=(id,nombre,n)=>{nombres.set(id,nombre);neto.set(id,(neto.get(id)||0)+n);};
  for(const r of registros) {
    if(r.tipo==='gasto') { sumar(r.pagador,r.nombrePagador,r.importe); for(const p of r.reparto) sumar(p.id,p.nombre,-p.importe); }
    else {sumar(r.deudor,r.nombreDeudor,r.importe);sumar(r.acreedor,r.nombreAcreedor,-r.importe);}
  }
  const deben=[...neto].filter(([,n])=>n<0).map(([id,n])=>({id,importe:-n}));
  const cobran=[...neto].filter(([,n])=>n>0).map(([id,importe])=>({id,importe}));
  const deudas=[];
  for(const d of deben) for(const c of cobran) {const importe=Math.min(d.importe,c.importe); if(importe) deudas.push({deudor:d.id,nombreDeudor:nombres.get(d.id),acreedor:c.id,nombreAcreedor:nombres.get(c.id),importe});d.importe-=importe;c.importe-=importe;}
  return deudas;
}
// Deudas sin saldar en las que participa un miembro, ya sea como deudor o como acreedor.
export function deudasPendientes(registros, miembro) {
  return saldos(registros).filter(d=>d.deudor===miembro||d.acreedor===miembro);
}
function describirDeudas(deudas, miembro, moneda) {
  const formato=new Intl.NumberFormat('es-ES',{style:'currency',currency:moneda||'EUR'});
  const partes=deudas.map(d=>d.deudor===miembro?`debes ${formato.format(d.importe/100)} a ${d.nombreAcreedor}`:`${d.nombreDeudor} te debe ${formato.format(d.importe/100)}`);
  // «a, b y c» en lugar de «a y b y c» cuando hay tres o más saldos.
  return new Intl.ListFormat('es',{style:'long',type:'conjunction'}).format(partes);
}
function saldosDeAntiguosMiembros(registros, miembros) {
  const netos = new Map();
  for (const deuda of saldos(registros)) {
    if (!miembros.has(deuda.deudor)) netos.set(deuda.deudor, (netos.get(deuda.deudor) ?? 0) - deuda.importe);
    if (!miembros.has(deuda.acreedor)) netos.set(deuda.acreedor, (netos.get(deuda.acreedor) ?? 0) + deuda.importe);
  }
  return netos;
}

function comprobarSaldosAntiguos(antes, registros, miembros) {
  for (const [id, saldo] of saldosDeAntiguosMiembros(registros, miembros)) {
    const anterior = antes.get(id) ?? 0;
    if (saldo !== anterior && (Math.sign(saldo) !== Math.sign(anterior) || Math.abs(saldo) > Math.abs(anterior))) {
      throw new ErrorHogar('El cambio dejaría una cuenta pendiente a alguien que ya salió del piso.', 409);
    }
  }
}

export function crearFinanzas(repositorio, hogares) {
  return {
    async consultar(id,email) {await hogares.consultar(id,email);return repositorio.operar(id,rs=>({movimientos:rs,saldos:saldos(rs)}),false);},
    async guardar(id,email,datos) {
      const hogar=await hogares.consultar(id,email);
      const propio=hogar.miembros.find(m=>m.propia);
      return repositorio.operar(id,async (rs,contexto)=>{
        // Membresías releídas con el piso bloqueado: quien ya ha salido no puede aparecer en el gasto.
        const vigente=m=>!contexto?.miembros||contexto.miembros.has(m.id);
        if(contexto?.miembros&&!(propio&&vigente(propio))) throw new ErrorHogar('El piso no existe o no formas parte de él.',404);
        if(typeof datos.id!=='string'||!/^[0-9a-f-]{36}$/i.test(datos.id)) throw new ErrorHogar('Solicitud inválida.',400);
        const existente=rs.find(r=>r.id===datos.id);
        if(existente && datos.nuevo) return {guardado:true};
        if(existente?.tipo==='devolucion') throw new ErrorHogar('Las devoluciones no se editan.',400);
        const miembro=id=>{const m=hogar.miembros.find(m=>m.id===id);if(!m||!vigente(m)) throw new ErrorHogar('Selecciona compañeros del piso.',400);return m;};
        const miembros = contexto?.miembros ?? new Set(hogar.miembros.map(m => m.id));
        const saldosAntes = saldosDeAntiguosMiembros(rs, miembros);
        let compra = existente?.compra;
        if (datos.compra !== undefined) {
          const { lista, productos } = datos.compra ?? {};
          const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
          if (!datos.nuevo || existente || datos.tipo !== 'gasto' || !uuid.test(lista) ||
              !Array.isArray(productos) || !productos.length || productos.length > 200 ||
              new Set(productos).size !== productos.length || productos.some(id => !uuid.test(id))) {
            throw new ErrorHogar('Selecciona productos comprados de una lista del piso.', 400);
          }
          const actuales = contexto?.productosCompra
            ? await contexto.productosCompra(lista)
            : (await hogares.listasCompra(id, email)).find(l => l.id === lista)?.productos ?? [];
          const yaIncluidos = new Set(rs.filter(r => r.compra?.lista === lista).flatMap(r => r.compra.productos));
          if (productos.some(id => yaIncluidos.has(id) || !actuales.some(p => p.id === id && p.comprado === true))) {
            throw new ErrorHogar('Algún producto ya está incluido en un gasto o no está marcado como comprado.', 409);
          }
          compra = { lista, productos };
        }
        const importe=centimos(datos.importe);
        let registro;
        if(datos.tipo==='devolucion') {
          const deuda=saldos(rs).find(d=>d.deudor===datos.deudor&&d.acreedor===datos.acreedor);
          if(!deuda||importe>deuda.importe) throw new ErrorHogar('El saldo ha cambiado. Recarga y revisa la devolución.',409);
          registro={id:datos.id,tipo:'devolucion',deudor:deuda.deudor,acreedor:deuda.acreedor,nombreDeudor:deuda.nombreDeudor,nombreAcreedor:deuda.nombreAcreedor,importe,fecha:new Date().toISOString().slice(0,10)};
        } else {
          if(typeof datos.concepto!=='string'||!datos.concepto.trim()||datos.concepto.trim().length>100) throw new ErrorHogar('Escribe un concepto de hasta 100 caracteres.',400);
          if(typeof datos.fecha!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(datos.fecha)||Number.isNaN(Date.parse(datos.fecha))||new Date(datos.fecha).toISOString().slice(0,10)!==datos.fecha) throw new ErrorHogar('Elige una fecha válida.',400);
          const pagador=miembro(datos.pagador);
          if(!Array.isArray(datos.reparto)||!datos.reparto.length||new Set(datos.reparto.map(p=>p.id)).size!==datos.reparto.length) throw new ErrorHogar('Selecciona participantes sin repetirlos.',400);
          const reparto=datos.reparto.map((p,i)=>({id:miembro(p.id).id,nombre:miembro(p.id).nombre,importe:datos.personalizado?centimos(p.importe,true):Math.floor(importe/datos.reparto.length)+(i<importe%datos.reparto.length?1:0)}));
          if(reparto.reduce((s,p)=>s+p.importe,0)!==importe) throw new ErrorHogar('El reparto debe sumar el importe total.',400);
          registro={id:datos.id,tipo:'gasto',concepto:datos.concepto.trim(),fecha:datos.fecha,pagador:pagador.id,nombrePagador:pagador.nombre,importe,reparto};
        }
        if (compra) registro.compra = compra;
        if(existente) rs.splice(rs.indexOf(existente),1,registro);else rs.push(registro);
        comprobarSaldosAntiguos(saldosAntes, rs, miembros);
        return {guardado:true};
      });
    },
    // Impide salir del piso con cuentas abiertas: después nadie podría saldarlas ni editar esos gastos.
    // La comprobación del saldo y la baja van en la misma transacción y con el mismo bloqueo del piso
    // que usan las escrituras de gastos.
    async abandonar(id,email) {
      await hogares.abandonar(id,email,async ({miembro,moneda},transaccion)=>{
        const pendientes=await repositorio.operar(id,rs=>deudasPendientes(rs,miembro),false,transaccion);
        if(pendientes.length) throw new ErrorHogar(`Antes de salir del piso salda tus cuentas: ${describirDeudas(pendientes,miembro,moneda)}.`,409);
      });
    },
    async eliminar(id, email, movimiento) {
      const hogar = await hogares.consultar(id, email);
      const propio = hogar.miembros.find(m => m.propia);
      return repositorio.operar(id, (registros, contexto) => {
        if (contexto?.miembros && !contexto.miembros.has(propio?.id)) {
          throw new ErrorHogar('El piso no existe o no formas parte de él.', 404);
        }
        const indice = registros.findIndex(registro => registro.id === movimiento);
        if (indice < 0) throw new ErrorHogar('El movimiento ya no existe.', 404);
        const miembros = contexto?.miembros ?? new Set(hogar.miembros.map(m => m.id));
        const antes = saldosDeAntiguosMiembros(registros, miembros);
        registros.splice(indice, 1);
        comprobarSaldosAntiguos(antes, registros, miembros);
        return { eliminado: true };
      });
    }
  };
}
