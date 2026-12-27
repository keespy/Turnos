# CSC - MiTurno

CSC - MiTurno permite gestionar la programación semanal por punto y área, administrar los datos del personal y registrar novedades de Televentas y Domiciliarios desde una pestaña unificada. Solo el administrador inicia sesión; el personal no tiene acceso a la aplicación.

## Estructura del proyecto

- `src/server.js`: servidor, API y lógica de turnos.
- `src/postgres-database.js`: conexión PostgreSQL para Supabase.
- `public/index.html`: interfaz web.
- `tests/server.test.js`: pruebas automatizadas.
- `netlify/functions/api.mjs`: proxy de Netlify hacia la API en Render.
- `scripts/import-sqlite-to-supabase.js`: importación única de datos SQLite.
- `netlify.toml` y `render.yaml`: configuración de publicación.
- `data/turnos.sqlite`: base de datos persistente local.
- `package.json`, `Dockerfile` y `compose.yaml`: ejecución y despliegue.

## Requisitos y ejecución

- Node.js 22.13 o superior (usa `node:sqlite`, incluido en Node).
- Desde esta carpeta, ejecuta `npm.cmd start` en Windows o `npm start` en otros sistemas.
- Abre `http://localhost:3000`.
- Para que el equipo entre desde otros dispositivos de la misma red, deja el servidor encendido y usa `http://<IP-del-servidor>:3000`; permite el puerto 3000 en el firewall local.
- Para una ejecución persistente, instala Docker y ejecuta `docker compose up -d --build`. El contenedor se reinicia automáticamente y mantiene la base de datos en un volumen.
- Docker Compose usa HTTP para la red local por defecto. Si se publica detrás de un proxy HTTPS, define `NODE_ENV=production` en un archivo `.env` junto al `compose.yaml` para activar cookies seguras.
- La API de nómina se puede configurar desde **Configuración > Nómina**, usando una URL HTTPS y un token Bearer opcional. También se aceptan endpoints HTTP en `localhost` para desarrollo. La credencial se cifra con AES-256-GCM y nunca se devuelve a la interfaz. Con SQLite, la clave se guarda junto a la base de datos en `turnos.sqlite.payroll-key`; conserva ambos archivos en el mismo almacenamiento persistente. Con PostgreSQL, configura `PAYROLL_CONFIG_ENCRYPTION_KEY` en el entorno y conserva esa clave: los ajustes cifrados se guardan en la base. Como alternativa, puedes definir `PAYROLL_API_URL` y `PAYROLL_API_TOKEN` en el entorno del servidor.
- Para que la generación dominical funcione, el servidor debe permanecer encendido. El domingo, hora de Colombia (`America/Bogota`), genera y guarda la semana siguiente. Si la semana ya fue generada automáticamente, no la repite.
- El archivo de datos se crea en `data/turnos.sqlite`. Configura `TURNOS_DB` para usar otra ubicación y conservar el archivo en almacenamiento persistente.
- La aplicación también puede usar PostgreSQL cuando se define `DATABASE_URL`; en ese modo no crea ni utiliza el archivo SQLite local.
- Las páginas abiertas sincronizan cambios compartidos automáticamente cada 15 segundos. El endpoint de salud está disponible en `/api/health`.

## Publicar en Netlify, Render y Supabase

La interfaz se publica como sitio estático en Netlify. Las rutas `/api/*` se envían a una Function de Netlify que actúa como proxy hacia el servidor Node.js de Render. Render ejecuta la API y se conecta directamente a PostgreSQL de Supabase. No pongas `DATABASE_URL` en Netlify ni en el HTML.

### Migrar la base SQLite existente

1. Crea un proyecto Supabase y copia la cadena de conexión PostgreSQL desde **Connect**. Usa el *Session pooler* si la conexión directa no está disponible en tu red. No compartas esa cadena: contiene la contraseña de la base.
2. Genera una clave nueva para cifrar credenciales de nómina:

   ```powershell
   node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
   ```

3. En PowerShell, define temporalmente la cadena y la clave (usa los valores reales solo en tu terminal local):

   ```powershell
   $env:DATABASE_URL = "postgresql://..."
   $env:PAYROLL_CONFIG_ENCRYPTION_KEY = "..."
   npm.cmd run db:import-sqlite
   ```

   El importador copia empleados, usuarios, turnos, novedades y configuración a una base Supabase vacía. No copia sesiones activas. La clave de nómina anterior se toma de `data/turnos.sqlite.payroll-key`; si antes configuraste `PAYROLL_CONFIG_ENCRYPTION_KEY` en el servidor SQLite, define también `PAYROLL_SOURCE_CONFIG_ENCRYPTION_KEY` con esa clave anterior. Conserva permanentemente la nueva clave para configurar Render; perderla impide descifrar el token de nómina almacenado.

4. Publica el proyecto como Blueprint en Render usando `render.yaml`. Configura `DATABASE_URL` con la cadena de Supabase y `PAYROLL_CONFIG_ENCRYPTION_KEY` con la clave nueva. El servicio está en el plan `starter` porque la generación automática dominical requiere que la API permanezca activa; ese plan puede generar cobros.
5. Sube el proyecto a un repositorio Git y conéctalo en Netlify. Configura la variable de entorno `RENDER_API_URL` con el origen HTTPS de Render, por ejemplo `https://csc-miturno-api.onrender.com` (sin `/api`). Netlify detecta `netlify.toml`, sirve `public/` y crea el proxy API. Vuelve a desplegar después de añadir o cambiar esa variable.
6. Abre la URL de Netlify, inicia sesión con `admin` / `admin` y cambia la contraseña temporal inmediatamente.

Para una instalación nueva sin datos SQLite, omite la importación y cambia `REQUIRE_DATABASE_IMPORT` a `false` en Render para que cree el usuario inicial y la programación. La URL pública es la URL asignada por Netlify. Verifica que `https://<servicio-render>/api/health` responda `{"status":"ok"}` y luego prueba el acceso desde Netlify.

## Acceso inicial

- Administrador: `admin` / `admin`
La aplicación obliga a cambiar la clave temporal del administrador antes de continuar. Para acceso fuera de una red local, publica el servidor detrás de HTTPS; en producción, `NODE_ENV=production` habilita cookies seguras.

## Programación

La programación separa Televentas y Domiciliarios y abre una vista por punto. Las semanas se pueden recorrer con las flechas o mediante desplazamiento horizontal continuo; puedes detenerte entre dos tarjetas para compararlas. Los encabezados de jornada y almuerzo muestran los parámetros de entre semana del turno de cada columna y no cambian por novedades o cambios de un día. Haz clic en una celda para editarla. Descanso, incapacidad y vacaciones se asignan al seleccionar su icono y se quitan al volver a pulsarlo; los cambios de hora se guardan al modificar el campo. En Domiciliarios, el icono del reloj activa o quita **Mostrar horario debajo del nombre en esta celda**. En días de descanso, incapacidad o vacaciones el horario se marca como referencia y no indica horas trabajadas. Para registrar una nota, escríbela y pulsa Enter; las notas de cada semana aparecen debajo de su tabla y se pueden editar o limpiar. **Cambiar con** intercambia inmediatamente el día elegido y registra las notas en esa sección. En Domiciliarios, ambas personas cambian de posición únicamente en ese día, también en la imagen descargada. La tabla de cada punto de Domiciliarios incluye una columna **Domi comodín**, sin persona asignada inicialmente; puedes asignar o quitar un domiciliario por día. Puedes restaurar la asignación automática de cada celda. En las columnas regulares de Domiciliarios puedes elegir a la persona que ocupa cada una. **Descargar imagen** guarda la programación como PNG sin las notas, incluidas las horas habilitadas y la columna de comodín. El botón de recarga circular regenera toda la semana seleccionada.

En **Novedades**, los accesos de Televentas y Domiciliarios abren vistas separadas de registro e historial. El menú lateral se expande al pasar el cursor o al enfocarlo con el teclado; también puedes fijarlo abierto con su botón superior. En **Configuración** están **Personal**, **Nómina**, **Parámetros**, cambio de contraseña y cierre de sesión. Personal se puede buscar, agregar, editar y retirar; las listas están separadas por área y punto. Los parámetros permiten configurar por punto y área los turnos, sus horarios y minutos de almuerzo, con valores diferentes entre semana, sábado y domingo. Puedes crear, arrastrar y eliminar turnos; los cambios se aplican al guardar y su orden define la rotación automática. Los turnos personalizados se usan en la programación y en el cálculo de nómina. Marca a quienes puedan cubrir como comodín desde su ficha de personal; solo esas personas y José aparecen como opciones. La descarga PNG muestra una tarjeta semanal por día e incluye el horario de domiciliarios solo en las celdas donde se haya activado. La base de datos agrega las tablas necesarias automáticamente y conserva los registros existentes.

En la ficha de cada persona de Televentas puedes seleccionar opcionalmente el subpunto **CENTEX**. Su punto de venta original y sus turnos no cambian.

En la columna **Domi comodín**, selecciona una persona y pulsa el reloj para guardar o quitar su horario de entrada y salida para ese día. El horario aparece debajo del nombre en la programación y en la imagen descargada; las celdas sin asignar quedan vacías en la imagen. Al cambiar o quitar la persona se elimina el horario de esa asignación.

Se conserva la rotación y la generación automática dominical. En **Configuración > Nómina**, el administrador selecciona año, mes y primera o segunda quincena. El servidor calcula turnos y horas del período con los horarios configurados, agrega las novedades registradas y envía el informe por POST a la URL configurada, con el token Bearer opcional. Se incluyen `periodo_inicio`, `periodo_fin`, `periodo`, `generado` y una lista `empleados` con turnos, novedades y totales de horas. La integración externa requiere que el servicio de nómina acepte este contrato JSON.

Ejecuta `npm.cmd test` para verificar el cálculo semanal y la ejecución automática.
