import { crearRepositorioFinanzasMemoria } from '../servidor/datos/datos-finanzas.js';
import express from 'express';
import { crearApiHogares } from '../servidor/api/api-hogares.js';
import { crearServicioHogares } from '../servidor/logica/hogares.js';
import { crearRepositorioHogaresMemoria } from '../servidor/datos/datos-hogares.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { crearFinanzas, centimos } from '../servidor/logica/finanzas.js';
test('el repositorio no conserva cambios fallidos ni modificaciones de una lectura', async () => {
  const repo = crearRepositorioFinanzasMemoria();
  await assert.rejects(repo.operar('piso', registros => { registros.push({ id: 'parcial' }); throw new Error('Error'); }));
  assert.deepEqual(await repo.operar('piso', registros => registros, false), []);
  await repo.operar('piso', registros => { registros.push({ id: 'solo-lectura' }); }, false);
  assert.deepEqual(await repo.operar('piso', registros => registros, false), []);
});
function preparar(){const miembros=['Marta','Ana','Carlos'].map(nombre=>({id:randomUUID(),nombre}));const servicio=crearFinanzas(crearRepositorioFinanzasMemoria(),{consultar:async(id,email)=>{if(email!=='permitido')throw new Error('Acceso denegado');return {miembros};}});const datos={id:randomUUID(),nuevo:true,tipo:'gasto',concepto:'Compra',importe:'10,00',fecha:'2026-11-13',pagador:miembros[0].id,reparto:miembros.map(m=>({id:m.id})),personalizado:false};return {servicio,miembros,datos};}
test('el reparto distribuye todos los céntimos y los reintentos no duplican gastos',async()=>{const {servicio,datos}=preparar();await servicio.guardar('piso','permitido',datos);await servicio.guardar('piso','permitido',datos);const estado=await servicio.consultar('piso','permitido');assert.equal(estado.movimientos.length,1);assert.deepEqual(estado.movimientos[0].reparto.map(p=>p.importe),[334,333,333]);assert.equal(estado.saldos.reduce((n,d)=>n+d.importe,0),666);});
test('rechaza repartos incorrectos, usuarios ajenos e importes inválidos',async()=>{const {servicio,datos}=preparar();await assert.rejects(servicio.guardar('piso','ajeno',datos));await assert.rejects(servicio.guardar('piso','permitido',{...datos,personalizado:true,reparto:datos.reparto.map(p=>({...p,importe:'1'}))}));await assert.rejects(servicio.guardar('piso','permitido',{...datos,pagador:randomUUID()}));for(const v of ['-1','0','1.001','Infinity','1e2'])assert.throws(()=>centimos(v));});
test('editar y eliminar recalcula saldos; las devoluciones parciales y sus reintentos son coherentes',async()=>{const {servicio,datos}=preparar();await servicio.guardar('piso','permitido',datos);await servicio.guardar('piso','permitido',{...datos,nuevo:false,importe:'12'});let estado=await servicio.consultar('piso','permitido');assert.equal(estado.movimientos[0].importe,1200);const deuda=estado.saldos[0];const pago={id:randomUUID(),nuevo:true,tipo:'devolucion',deudor:deuda.deudor,acreedor:deuda.acreedor,importe:'2'};await servicio.guardar('piso','permitido',pago);await servicio.guardar('piso','permitido',pago);estado=await servicio.consultar('piso','permitido');assert.equal(estado.movimientos.length,2);assert.equal(estado.saldos.reduce((s,d)=>s+d.importe,0),600);await assert.rejects(servicio.guardar('piso','permitido',{...pago,id:randomUUID(),importe:'999'}));await servicio.eliminar('piso','permitido',pago.id);await servicio.eliminar('piso','permitido',datos.id);assert.deepEqual((await servicio.consultar('piso','permitido')).saldos,[]);});


let pisos=0;
function prepararPiso(){
  const hogares=crearServicioHogares(crearRepositorioHogaresMemoria({buscarPorEmail:async email=>({nombre:email.split('@')[0],estado:'activo'})}));
  const finanzas=crearFinanzas(crearRepositorioFinanzasMemoria(),hogares);
  const gastar=async(id,pagador,importe)=>{const {miembros}=await hogares.consultar(id,'marta@example.com');const datos={id:randomUUID(),nuevo:true,tipo:'gasto',concepto:'Compra',importe,fecha:'2026-11-13',pagador:miembros.find(m=>m.nombre===pagador).id,reparto:miembros.map(m=>({id:m.id})),personalizado:false};await finanzas.guardar(id,'marta@example.com',datos);};
  const crear=async(invitados=['ana@example.com'])=>{const hogar=await hogares.crear('marta@example.com',`Piso ${++pisos}`,randomUUID());for(const email of invitados) await hogares.unir(email,hogar.invitacion.codigo);return hogar;};
  const devolver=async(id,importe)=>{const [deuda]=(await finanzas.consultar(id,'ana@example.com')).saldos;await finanzas.guardar(id,'ana@example.com',{id:randomUUID(),nuevo:true,tipo:'devolucion',deudor:deuda.deudor,acreedor:deuda.acreedor,importe});};
  return {hogares,finanzas,gastar,crear,devolver};
}
test('no se puede salir del piso debiendo dinero y el mensaje indica cuánto y a quién',async()=>{
  const {hogares,finanzas,gastar,crear}=prepararPiso();const hogar=await crear();
  await gastar(hogar.id,'marta','10,00');
  await assert.rejects(finanzas.abandonar(hogar.id,'ana@example.com'),error=>error.status===409&&/debes 5,00\s€ a marta/.test(error.message));
  assert.equal((await hogares.consultar(hogar.id,'marta@example.com')).miembros.length,2);
});
test('tampoco se puede salir si a uno le deben dinero',async()=>{
  const {finanzas,gastar,crear}=prepararPiso();const hogar=await crear();
  await gastar(hogar.id,'ana','7,51');
  await assert.rejects(finanzas.abandonar(hogar.id,'ana@example.com'),error=>error.status===409&&/marta te debe 3,76\s€/.test(error.message));
});
test('con las cuentas saldadas o sin gastos se sale del piso; si no se pertenece a él no pasa nada',async()=>{
  const {hogares,finanzas,gastar,crear,devolver}=prepararPiso();
  const sinGastos=await crear();
  await finanzas.abandonar(sinGastos.id,'ajeno@example.com');
  await finanzas.abandonar(sinGastos.id,'ana@example.com');
  assert.deepEqual(await hogares.listar('ana@example.com'),[]);
  const hogar=await crear();
  await gastar(hogar.id,'marta','10,00');
  await devolver(hogar.id,'2');
  await assert.rejects(finanzas.abandonar(hogar.id,'ana@example.com'),{status:409});
  await devolver(hogar.id,'3');
  await finanzas.abandonar(hogar.id,'ana@example.com');
  assert.deepEqual(await hogares.listar('ana@example.com'),[]);
});
test('con tres o más saldos pendientes el aviso los enumera con comas y una sola «y»',async()=>{
  const {finanzas,gastar,crear}=prepararPiso();const hogar=await crear(['ana@example.com','carlos@example.com','dani@example.com']);
  for(const pagador of ['marta','carlos','dani']) await gastar(hogar.id,pagador,'40,00');
  await assert.rejects(finanzas.abandonar(hogar.id,'ana@example.com'),error=>{
    assert.match(error.message,/: debes 10,00\s€ a \w+, debes 10,00\s€ a \w+ y debes 10,00\s€ a \w+\.$/);
    return error.status===409;
  });
});
test('al administrador que además debe dinero se le avisa primero de que el piso necesita otro administrador',async()=>{
  const {finanzas,gastar,crear}=prepararPiso();const hogar=await crear();
  await gastar(hogar.id,'ana','10,00');
  await assert.rejects(finanzas.abandonar(hogar.id,'marta@example.com'),error=>error.status===409&&/necesita un administrador/.test(error.message));
});
test('la API de abandonar responde 409 con saldo pendiente y deja salir tras saldarlo',async t=>{
  const {hogares,finanzas,gastar,crear,devolver}=prepararPiso();const hogar=await crear();
  await gastar(hogar.id,'marta','10,00');
  const app=express();app.use(express.json());
  app.use((req,res,next)=>{req.usuario={email:req.get('x-usuario-prueba')};next();});
  app.use('/api/hogares',crearApiHogares(hogares,finanzas));
  const servidor=app.listen(0,'127.0.0.1');
  t.after(()=>{servidor.closeAllConnections();servidor.close();});
  await new Promise(resolve=>servidor.once('listening',resolve));
  const abandonar=()=>fetch(`http://127.0.0.1:${servidor.address().port}/api/hogares/${hogar.id}/abandonar`,{method:'POST',headers:{'Content-Type':'application/json','x-usuario-prueba':'ana@example.com'},body:'{}'});
  let respuesta=await abandonar();
  assert.equal(respuesta.status,409);
  assert.match((await respuesta.json()).error,/salda tus cuentas/);
  assert.equal((await hogares.listar('ana@example.com')).length,1);
  await devolver(hogar.id,'5');
  respuesta=await abandonar();
  assert.equal(respuesta.status,200);
  assert.deepEqual(await hogares.listar('ana@example.com'),[]);
});

test('borrar una devolución no vuelve a crear deuda para quien ya salió', async () => {
  const { finanzas, gastar, crear, devolver } = prepararPiso();
  const { id } = await crear();
  await gastar(id, 'marta', '10');
  await devolver(id, '5');
  const estado = await finanzas.consultar(id, 'marta@example.com');
  const devolucion = estado.movimientos.find(m => m.tipo === 'devolucion');
  await finanzas.abandonar(id, 'ana@example.com');
  await assert.rejects(finanzas.eliminar(id, 'marta@example.com', devolucion.id), { status: 409 });
  assert.deepEqual((await finanzas.consultar(id, 'marta@example.com')).saldos, []);
});

test('la previsualización no guarda tareas y la confirmación conserva el mismo reparto', async () => {
  const { hogares, crear } = prepararPiso();
  const { id } = await crear();
  const email = 'marta@example.com';
  const { miembros } = await hogares.consultar(id, email);
  const datos = {
    solicitud: randomUUID(),
    titulos: ['Cocina', 'Salón', 'Baño'],
    participantes: miembros.map(m => m.id)
  };
  const antes = await hogares.tareas(id, email);
  const vista = await hogares.sortearTareas(id, email, datos, { previsualizar: true });
  assert.deepEqual(await hogares.tareas(id, email), antes);
  assert.deepEqual(await hogares.sortearTareas(id, email, datos), vista);
});

test('solo un gasto puede registrar los mismos productos comprados', async () => {
  const { hogares, finanzas, crear } = prepararPiso();
  const { id } = await crear();
  const email = 'marta@example.com';
  const lista = randomUUID();
  const producto = randomUUID();
  await hogares.crearListaCompra(id, email, { id: lista, nombre: 'Supermercado' });
  await hogares.agregarProductoCompra(id, email, lista, { id: producto, nombre: 'Pan', cantidad: '1' });
  await hogares.modificarProductoCompra(id, email, lista, producto, true);
  const { miembros } = await hogares.consultar(id, email);
  const datos = {
    id: randomUUID(), nuevo: true, tipo: 'gasto', concepto: 'Compra', importe: '12',
    fecha: '2026-11-13', pagador: miembros.find(m => m.propia).id,
    reparto: miembros.map(m => ({ id: m.id })), compra: { lista, productos: [producto] }
  };
  const resultados = await Promise.allSettled([
    finanzas.guardar(id, email, datos),
    finanzas.guardar(id, email, { ...datos, id: randomUUID() })
  ]);
  assert.equal(resultados.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(resultados.find(r => r.status === 'rejected').reason.status, 409);
  const { movimientos } = await finanzas.consultar(id, email);
  assert.equal(movimientos.length, 1);
  assert.deepEqual(movimientos[0].compra, datos.compra);
});
