import { crearCanalAvisos } from './datos/avisos-en-vivo.js';
import { crearFinanzas } from './logica/finanzas.js';
import { crearRepositorioFinanzasMemoria, crearRepositorioFinanzasPostgres } from './datos/datos-finanzas.js';
import { prepararDatos } from './datos/preparar-datos.js';
// Capa API: recibe peticiones HTTP, llama a la lógica
// y devuelve respuestas al cliente.
import express from 'express';
import session from 'express-session';
import { AlmacenSesionesPostgres } from './datos/sesiones-postgres.js';
import {
  crearServicioUsuarios,
  dominioPermitido
} from './logica/logica.js';
import { crearRepositorioUsuarios } from './datos/datos.js';
import { crearConexion } from './datos/conexion.js';
import { crearRepositorioUsuariosPostgres } from './datos/datos-postgres.js';
import { fileURLToPath } from 'node:url';
import { registrarActividad } from './infraestructura/actividad.js';
import { crearCorreoConfirmacion } from './infraestructura/correo.js';
import { crearServicioConfirmacion } from './logica/confirmacion.js';
import { crearOAuthGoogle } from './infraestructura/oauth-google.js';
import { crearServicioIdentidadGoogle } from './logica/identidad-google.js';
import { crearRepositorioHogaresPostgres, crearRepositorioHogaresMemoria } from './datos/datos-hogares.js';
import { crearServicioHogares } from './logica/hogares.js';
import { crearApiHogares } from './api/api-hogares.js';

// Creamos la aplicación Express.
const app = express();
const enProduccion = process.env.NODE_ENV === 'production';

// Cloud Run termina HTTPS en el proxy que está delante de Express.
if (enProduccion) app.set('trust proxy', 1);

// Las pruebas usan memoria; la aplicación utiliza PostgreSQL.
const usarMemoria = process.env.NODE_ENV === 'test';

const conexion = usarMemoria ? null : crearConexion();

const repositorioUsuarios = usarMemoria
  ? crearRepositorioUsuarios()
  : crearRepositorioUsuariosPostgres(conexion);

// Comprobamos la conexión y la existencia de la tabla antes de arrancar.
if (conexion) {
  await prepararDatos(conexion);
}

const servicioUsuarios = crearServicioUsuarios(repositorioUsuarios);
const identidadGoogle = crearServicioIdentidadGoogle(repositorioUsuarios);
let oauthGoogle;
try {
  oauthGoogle = crearOAuthGoogle();
} catch {
  registrarActividad('google_no_configurado', { codigo: 503 });
}

// El login sigue disponible mientras se configura el proveedor de correo.
let servicioConfirmacion;
try {
  servicioConfirmacion = crearServicioConfirmacion(
    servicioUsuarios, crearCorreoConfirmacion()
  );
} catch {
  registrarActividad('correo_no_configurado', { codigo: 503 });
}

// Usamos el puerto del entorno o el 3000 por defecto.
const puerto = process.env.PORT || 3000;

// Permite leer el cuerpo JSON de las peticiones.
app.use('/api/hogares', express.json({ limit: '850kb' }));
app.use('/api/cuenta', express.json({ limit: '850kb' }));
app.use(express.json());

// Los errores de lectura del cuerpo también se devuelven en JSON.
app.use((error, req, res, next) => {
  if (error.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Los datos son demasiado grandes. Si adjuntaste una foto, usa una de hasta 600 KB.' });
  }
  if (error.status === 400) {
    return res.status(400).json({
      error: 'El cuerpo debe ser JSON válido.'
    });
  }

  next(error);
});

// El secreto debe estar configurado antes de arrancar.
const secretoSesion = process.env.SESSION_SECRET;

if (!secretoSesion || secretoSesion.trim() === '') {
  throw new Error('Falta configurar SESSION_SECRET en el entorno.');
}

// Conserva la sesión entre las peticiones del navegador.
// En PostgreSQL, la sesión sobrevive a reinicios y cambios de instancia.
app.use(session({
  secret: secretoSesion,
  ...(conexion ? { store: new AlmacenSesionesPostgres(conexion) } : {}),
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: enProduccion,
    maxAge: 1000 * 60 * 60
  }
}));

// Localizamos la carpeta cliente tomando como referencia este archivo.
const carpetaCliente = fileURLToPath(
  new URL('../cliente/', import.meta.url)
);

// Servimos sus archivos. En la ruta "/" se mostrará index.html.
app.use(express.static(carpetaCliente));

// Solo indica disponibilidad; no expone credenciales del cliente OAuth.
app.get('/api/auth/google/config', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ disponible: Boolean(oauthGoogle) });
});

app.get('/api/auth/google', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  if (!oauthGoogle) return res.redirect('/?google=no_disponible');
  try {
    let emailVincular;
    if (req.query.vincular === '1') {
      const usuario = await servicioUsuarios.obtenerUsuarioActivo(req.session.email);
      emailVincular = usuario.email;
    }
    const { intento, url } = await oauthGoogle.iniciar(emailVincular);
    req.session.oauthGoogle = intento;
    req.session.save(error => {
      if (error) return res.redirect('/?google=error');
      res.redirect(url);
    });
  } catch {
    res.redirect('/?google=error');
  }
});

app.get('/api/auth/google/callback', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  const intento = req.session.oauthGoogle;
  delete req.session.oauthGoogle;
  try {
    // Consume el intento incluso si Google rechaza o falla el acceso.
    await new Promise((resolve, reject) => req.session.save(error => error ? reject(error) : resolve()));
    if (!oauthGoogle) throw new Error('Google no está configurado.');
    const perfil = await oauthGoogle.completar(req.query, intento);
    const usuario = await identidadGoogle.acceder(perfil, intento.emailVincular);
    await new Promise((resolve, reject) => req.session.regenerate(error => error ? reject(error) : resolve()));
    req.session.email = usuario.email;
    await new Promise((resolve, reject) => req.session.save(error => error ? reject(error) : resolve()));
    registrarActividad('login_google_correcto', { email: usuario.email, rol: usuario.rol });
    res.redirect(intento.emailVincular ? '/?google=vinculado' : '/');
  } catch (error) {
    registrarActividad('login_google_rechazado', { codigo: 401 });
    // Nunca se devuelven errores del proveedor, códigos o tokens al navegador.
    res.redirect(error.code === 'VINCULAR_GOOGLE' ? '/?google=vincular' : '/?google=error');
  }
});

// Exige una sesión válida y consulta el estado actual del usuario.
async function exigirSesion(req, res, next) {
  res.set('Cache-Control', 'no-store');

  if (!req.session.email) {
    registrarActividad('acceso_sin_sesion', {
      codigo: 401
    });

    return res.status(401).json({
      error: 'Debes iniciar sesión.'
    });
  }

  try {
    req.usuario = await servicioUsuarios.obtenerUsuarioActivo(
      req.session.email
    );
  } catch (error) {
    return req.session.destroy((errorSesion) => {
      if (errorSesion) {
        return res.status(500).json({
          error: 'No se pudo invalidar la sesión.'
        });
      }

      res.clearCookie('connect.sid', { path: '/' });

      registrarActividad('sesion_invalidada', {
        codigo: 401
      });

      res.status(401).json({
        error: 'La sesión ya no es válida.'
      });
    });
  }

  next();
}

const repositorioHogares = usarMemoria
  ? crearRepositorioHogaresMemoria(repositorioUsuarios)
  : crearRepositorioHogaresPostgres(conexion);
const servicioHogares = crearServicioHogares(repositorioHogares);
const repositorioFinanzas = usarMemoria ? crearRepositorioFinanzasMemoria() : crearRepositorioFinanzasPostgres(conexion);
app.use('/api/hogares', exigirSesion, crearApiHogares(servicioHogares, crearFinanzas(repositorioFinanzas, servicioHogares), crearCanalAvisos(conexion)));

// Solo permite continuar a un administrador.
function exigirAdministrador(req, res, next) {
  if (req.usuario.rol !== 'administrador') {
    registrarActividad('acceso_administrador_rechazado', {
      email: req.usuario.email,
      rol: req.usuario.rol,
      codigo: 403
    });

    return res.status(403).json({
      error: 'Esta operación requiere el rol de administrador.'
    });
  }

  next();
}

// Un usuario puede eliminar su cuenta; un administrador, cualquiera.
function permitirEliminarCuenta(req, res, next) {
  const emailObjetivo = req.params.email.trim().toLowerCase();

  if (
    req.usuario.rol !== 'administrador' &&
    req.usuario.email !== emailObjetivo
  ) {
    registrarActividad('eliminacion_rechazada', {
      email: req.usuario.email,
      codigo: 403
    });

    return res.status(403).json({
      error: 'Solo puedes eliminar tu propia cuenta.'
    });
  }

  next();
}

// GET: consulta el estado de la aplicación.
app.get('/api/estado', (req, res) => {
  res.json({
    mensaje: 'Servidor funcionando',
    persistenciaConfigurada: !usarMemoria
  });
});

// POST público: comprueba el dominio sin requerir sesión.
app.post('/api/prueba/dominio', (req, res) => {
  try {
    const permitido = dominioPermitido(req.body?.email);
    res.status(200).json({ permitido });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// POST: recibe los datos del registro y delega las reglas en la lógica.
app.post('/api/usuarios', async (req, res) => {
  if (!servicioConfirmacion) {
    return res.status(503).json({
      error: 'El registro no está disponible temporalmente. Inténtalo más tarde.'
    });
  }
  try {
    const { email, nombre, clave } = req.body ?? {};

    const usuario = await servicioConfirmacion.registrar(
      email,
      nombre,
      clave
    );

    registrarActividad('usuario_creado', {
      email: usuario.email,
      rol: usuario.rol,
      estado: usuario.estado
    });

    registrarActividad(usuario.correoEnviado
      ? 'confirmacion_enviada' : 'confirmacion_envio_fallido', { codigo: usuario.correoEnviado ? 200 : 502 });
    res.status(201).json(usuario);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// Reenvío con credenciales; no basta con conocer el email de otra persona.
const reenvios = new Map();
app.post('/api/confirmacion/reenviar', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!servicioConfirmacion) {
    return res.status(503).json({ error: 'El servicio de correo no está disponible.' });
  }
  const { email, clave } = req.body ?? {};
  const ahora = Date.now();
  for (const [direccion, caduca] of reenvios) {
    if (caduca <= ahora) reenvios.delete(direccion);
  }
  const direccion = req.ip;
  if (reenvios.has(direccion)) {
    return res.status(429).json({ error: 'Espera un minuto antes de solicitar otro correo.' });
  }
  reenvios.set(direccion, ahora + 60000);
  try {
    const enviado = await servicioConfirmacion.reenviar(email, clave);
    registrarActividad(enviado ? 'confirmacion_enviada' : 'confirmacion_envio_fallido', {
      codigo: enviado ? 200 : 502
    });
    res.status(enviado ? 200 : 502).json(enviado
      ? { mensaje: 'Correo enviado. Revisa tu bandeja de entrada y spam.' }
      : { error: 'No se pudo enviar el correo. Espera un minuto y vuelve a intentarlo.' });
  } catch {
    res.status(400).json({ error: 'No se pudo reenviar la confirmación con esos datos.' });
  }
});

// Los enlaces nuevos entregan el token por POST para evitar URLs en los logs.
app.post('/api/confirmar', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  try {
    const { email, token } = req.body ?? {};
    await servicioUsuarios.confirmarUsuario(email, token);
    registrarActividad('usuario_confirmado', { codigo: 200 });
    res.json({ mensaje: 'Cuenta confirmada. Ya puedes iniciar sesión.' });
  } catch {
    res.status(400).json({ error: 'El enlace de confirmación no es válido o ha caducado.' });
  }
});

// GET: solo el administrador puede listar usuarios.
app.get(
  '/api/usuarios',
  exigirSesion,
  exigirAdministrador,
  async (req, res) => {
    const usuarios = await servicioUsuarios.obtenerUsuarios();
    res.json(usuarios);
  }
);

// GET: solo el administrador puede consultar si una cuenta está activa.
app.get(
  '/api/usuarios/:email/activo',
  exigirSesion,
  exigirAdministrador,
  async (req, res) => {
    try {
      const email = req.params.email;
      const activo = await servicioUsuarios.usuarioActivo(email);

      res.json({ activo });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  }
);

// DELETE: permite eliminar la cuenta al dueño o a un administrador.
app.delete(
  '/api/usuarios/:email',
  exigirSesion,
  permitirEliminarCuenta,
  async (req, res) => {
    try {
      const email = req.params.email;
      const usuario = await servicioUsuarios.eliminarUsuario(email);

      registrarActividad('usuario_eliminado', {
        email: usuario.email,
        estado: usuario.estado
      });

      res.json(usuario);
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  }
);

// POST: comprueba las credenciales y crea una sesión.
app.post('/api/login', async (req, res) => {
  let usuario;

  try {
    const { email, clave } = req.body ?? {};
    usuario = await servicioUsuarios.iniciarSesion(email, clave);
  } catch (error) {
    registrarActividad('login_rechazado', {
      codigo: 401
    });

    return res.status(401).json({ error: error.message });
  }

  // Creamos un identificador nuevo para la sesión al iniciar sesión.
  req.session.regenerate((error) => {
    if (error) {
      return res.status(500).json({
        error: 'No se pudo crear la sesión.'
      });
    }

    // Guardamos únicamente el email, nunca la contraseña ni su hash.
    req.session.email = usuario.email;

    // Guardamos la sesión antes de responder al navegador.
    req.session.save((error) => {
      if (error) {
        return res.status(500).json({
          error: 'No se pudo guardar la sesión.'
        });
      }

      registrarActividad('login_correcto', {
        email: usuario.email,
        rol: usuario.rol
      });

      res.json(usuario);
    });
  });
});

// GET: confirma una cuenta mediante el código recibido en el enlace.
app.get('/api/confirmar', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');

  try {
    const { email, token } = req.query;

    await servicioUsuarios.confirmarUsuario(email, token);

    res.type('text').send(
      'Cuenta confirmada. Vuelve a la página principal para iniciar sesión.'
    );
  } catch (error) {
    res.status(400).type('text').send(error.message);
  }
});

// GET: consulta el usuario de la sesión actual.
app.get('/api/sesion', exigirSesion, (req, res) => {
  res.json(req.usuario);
});
app.get('/api/cuenta', exigirSesion, async (req, res) => {
  res.json(await servicioUsuarios.consultarPerfil(req.usuario.email));
});
app.post('/api/cuenta', exigirSesion, async (req, res) => {
  const origen = req.get('origin');
  if (origen && origen !== `${req.protocol}://${req.get('host')}` && origen !== process.env.APP_URL) {
    return res.status(403).json({ error: 'El origen de la solicitud no está permitido.' });
  }
  if (!req.is('application/json')) return res.status(415).json({ error: 'Envía los datos en JSON.' });
  try {
    res.json(await servicioUsuarios.editarPerfil(req.usuario.email, req.body));
  } catch (error) {
    res.status(error.status || 500).json({ error: error.status ? error.message : 'No se pudo guardar tu perfil. Inténtalo de nuevo.' });
  }
});

// POST: elimina la sesión del servidor y la cookie del navegador.
app.post('/api/logout', (req, res) => {
  res.set('Cache-Control', 'no-store');

  // Conservamos el email antes de destruir la sesión.
  const email = req.session.email;

  req.session.destroy((error) => {
    if (error) {
      return res.status(500).json({
        error: 'No se pudo cerrar la sesión.'
      });
    }

    res.clearCookie('connect.sid', { path: '/' });

    registrarActividad('logout_correcto', {
      email: email ?? null
    });

    res.json({
      mensaje: 'Sesión cerrada.'
    });
  });
});

// Prepara una cuenta de prueba en desarrollo o en las pruebas.
if (
  ['development', 'test'].includes(process.env.NODE_ENV) &&
  process.env.CREAR_USUARIO_PRUEBA === 'true'
) {
  const email = process.env.USUARIO_PRUEBA_EMAIL;
  const clave = process.env.USUARIO_PRUEBA_CLAVE;

  if (typeof email !== 'string' || email.trim() === '') {
    throw new Error('Falta configurar USUARIO_PRUEBA_EMAIL.');
  }

  const existente = await repositorioUsuarios.buscarPorEmail(
    email.trim().toLowerCase()
  );

  if (!existente) {
    await servicioUsuarios.agregarUsuario(
      email,
      'Usuario de prueba',
      clave
    );

    const token = await servicioUsuarios.generarConfirmacion(email);
    await servicioUsuarios.confirmarUsuario(email, token);

    console.log('Cuenta de prueba creada.');
  } else {
    console.log('La cuenta de prueba ya existe; se conserva su estado.');
  }
}

// Crea un administrador ficticio solo en las pruebas en memoria.
if (
  usarMemoria &&
  process.env.CREAR_ADMIN_PRUEBA === 'true'
) {
  const email = 'admin-prueba@example.com';

  await servicioUsuarios.agregarUsuario(
    email,
    'Administrador de prueba',
    'clave-ficticia-admin'
  );

  const token = await servicioUsuarios.generarConfirmacion(email);
  await servicioUsuarios.confirmarUsuario(email, token);

  const usuario = await repositorioUsuarios.buscarPorEmail(email);
  usuario.rol = 'administrador';

  await repositorioUsuarios.guardar(usuario);
}

// Arrancamos el servidor para escuchar peticiones.
const servidor = app.listen(puerto, error => {
  if (error) {
    console.error(error.code === 'EADDRINUSE'
      ? `El puerto ${puerto} ya está ocupado. Cierra el servidor anterior con Ctrl+C antes de ejecutar npm start.`
      : `No se pudo iniciar el servidor en el puerto ${puerto}: ${error.message}`);
    process.exit(1);
  }
  const puertoAsignado = servidor.address().port;
  console.log(`Servidor en http://localhost:${puertoAsignado}`);
});
