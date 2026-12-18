# Frontend - DriveShare

Aplicación de escritorio Electron para gestionar facturas y albaranes con Google Drive, backend Express y análisis con IA.

## Funcionalidad principal

- Login con Google mediante el backend.
- Navegación y búsqueda de archivos/carpetas en Google Drive.
- Subida única de documentos: se pueden mezclar facturas y albaranes y la IA identifica cada tipo automáticamente.
- Al arrastrar archivos o elegir una carpeta, se recorren sus subcarpetas. Si hay extensiones no admitidas, un único aviso muestra cuántos archivos entraron en la cola y cuántos se omitieron, con hasta cinco nombres. Los ZIP no se abren: descomprímelos primero para incluir sus documentos. El aviso no detiene la cola.
- Envío de documentos al backend para análisis asíncrono con IA.
- Polling de jobs y cancelación de elementos en cola.
- En la cola, **Reanudar** continúa el mismo documento tras un fallo temporal. Los errores definitivos y las operaciones con resultado incierto que podrían duplicar una extracción no ofrecen ese botón. Los errores recuperables esperan una acción manual incluso al reabrir la aplicación.
- **Subido** indica cuándo se confirmó el archivo en Drive (se usa su fecha de creación cuando está disponible); **Procesado**, cuándo terminó correctamente el flujo del documento. Ambas fechas se muestran en hora local, `DD/MM/AAAA HH:mm`. Un guion indica que la fecha aún no existe o no se registró en esa versión.
- **Acción necesaria** distingue las decisiones sobre duplicados, los archivos que hay que recuperar y las subidas pendientes de reanudar del aviso final de la cola. Si el sistema no muestra el aviso de escritorio, la indicación sigue en la aplicación.
- **Ocultar completados de esta vista** solo oculta las filas que ya han terminado correctamente. **Mostrar ocultos** las recupera. Esta preferencia es local a la cuenta y al equipo; no cancela trabajos ni borra documentos de Drive, del disco o del historial.
- Persistencia de las extracciones de IA en PostgreSQL y comparación de facturas contra albaranes por totales desde la base de datos.
- Comparación automática de documentos relacionados, independientemente del orden de subida; Drive solo representa su estado visual (`No procesado`, `No comparado`, `Documentos`).
- Vista **Datos** en modo solo lectura para consultar facturas, albaranes, proveedores, pedidos y actividad reciente sin exponer identificadores ni campos técnicos.
- Envío de emails de resultado mediante Gmail autenticado. Si la base de datos confirma que faltan albaranes al procesar una factura, se envía un único aviso con los números pendientes. Se notifica el resultado de la comparación cuando una factura tiene todos sus albaranes relacionados: verde si no hay diferencias, amarillo si solo hay diferencias de 1 céntimo y rojo si existe alguna diferencia de 2 céntimos o más. La calidad documental clasifica campos como `mortal`, `critico`, `medio` o `indiferente`: el aviso `🚨` se reserva para número, total o referencias imprescindibles ausentes, o `confidence < 0.60`; los avisos no mortales no generan emails automáticos.
- Actualización automática con `electron-updater` y releases de GitHub.
- Módulo **PEDIR**: catálogo de productos de alimentación por categorías, cantidades según métrica, proveedores con contacto de pedidos, resumen y borradores de emails agrupados por proveedor antes de su envío individual por Gmail.

## Requisitos

En la rama de pruebas, el envío documental reutiliza la clave de cada elemento de
la cola (`queueId`) incluso si se pierde la respuesta HTTP. Cada reintento abre
de nuevo el archivo; no se reutiliza un multipart consumido. La reserva y el spool usan la
migración 007; los reintentos de análisis normal usan la 008. Todas las subidas envían el token
de acceso por cabecera `Authorization: Bearer`, nunca como campo multipart. Un `401` previo a la
recepción permite renovar una vez y reabrir el archivo sin cambiar la reserva ni la selección.
El envío a Drive sin reserva no se repite automáticamente tras una respuesta incierta.
Actualizar cliente y backend coordinadamente: el backend nuevo rechaza con `401` los instaladores
antiguos, y el cliente nuevo no vuelve al protocolo antiguo. El runtime Electron no se ha actualizado.
Para staging establecer `BACKEND_URL` explícitamente y usar un perfil y Drive de pruebas.

- Para instalar y compilar: Node.js 22 (mínimo 22.12.0) y npm.
- Windows para el build actualmente soportado.
- Backend accesible por `BACKEND_URL` o por la URL de producción por defecto.
- Credenciales OAuth configuradas en el backend.
- Recursos de build si se quiere empaquetar instalador Windows: iconos, binarios y `ocr.exe` según `package.json`.

## Instalación

```bash
npm ci
```

Si estás inicializando dependencias sin lock limpio:

```bash
npm install
```

## Variables de entorno

El código lee variables desde `process.env`. El archivo `.env` no se carga automáticamente por Electron salvo que se añada un cargador explícito; por ello `.env.example` sirve como referencia de configuración, no como cargador de variables. Para desarrollo se recomienda usar scripts npm o variables del sistema.

Copia el ejemplo si quieres documentar valores locales; copiarlo no altera el comportamiento de Electron mientras no se añada un cargador explícito:

```bash
copy .env.example .env
```

Por ejemplo, para definir una URL personalizada en la terminal actual de PowerShell:

```powershell
$env:BACKEND_URL = 'http://localhost:3000'; npm run start:prod
```

Variables usadas:

| Variable | Uso |
| --- | --- |
| `BACKEND_URL` | URL base del backend. Si falta, usa la URL de producción configurada en `main.js`. |
| `NODE_ENV` | Si vale `production`, activa por defecto el uso de refresh tokens propios. |
| `ENABLE_REFRESH_TOKENS` | Fuerza uso de refresh tokens propios. Si falta, se activa en producción/app empaquetada. |
| `RESET_SESSION_ON_START` | Si vale `true`, borra sesiones guardadas al iniciar. |
| `ENABLE_STARTUP_NO_PROCESADO_SCAN` | Si vale `true`, escanea automáticamente las carpetas `No procesado` al iniciar con una sesión válida o después de un login principal. Por defecto está desactivado. |
| `DRIVE_UPLOAD_TIMEOUT_MS` | Timeout de uploads a Drive. Por defecto `180000`. |
| `DRIVE_UPLOAD_CONCURRENCY` | Concurrencia de uploads a Drive. Por defecto `3`. |

## Ejecución

Usar backend de producción por defecto:

```bash
npm run start:prod
```

Usar backend local en Windows:

```bash
npm run start:local
```

El script local define:

```text
BACKEND_URL=http://localhost:3000
```

## Build

Windows:

```bash
npm run build:win
```

También existen scripts `build:mac` y `build:linux`, pero el código y recursos actuales están orientados a Windows (`ocr.exe`, rutas `assets/bin/win`, target NSIS). No asumir compatibilidad real con macOS/Linux sin revisar recursos y empaquetado.

## Recursos requeridos para empaquetar

La configuración `build.extraResources` de `package.json` espera:

```text
assets/icon.ico
assets/icon.icns
assets/icon.png
assets/manuals/Manual de usuario DriveShare.pdf
assets/bin/win/
ocr/ocr.exe
```

En un clon limpio estos recursos pueden no existir. El workflow de release también necesita tenerlos disponibles antes de ejecutar `npm run build:win`.

El manual de usuario se distribuye como recurso adicional de Electron en `resources/manuals/` y se abre desde el botón **Manual de usuario** de la aplicación.

Consulta `assets/bin/README.md` para detalles de los binarios.

## Release y actualizaciones

Repositorio de actualizaciones: `JacoboBN/Desarrollada_BGO_Frontend`. Sube el cambio de versión (package.json y lockfile) y la etiqueta `vX.Y.Z` correspondiente. No crees una release a mano ni uses `--publish always`.

GitHub Actions compila Windows con `--publish never`. Un solo publicador por etiqueta carga el instalador, su `.blockmap` y `latest.yml` en un borrador, compara los archivos remotos con la compilación y comprueba el SHA-512 del manifiesto. Solo entonces lo hace público y verifica la descarga sin credenciales. Si falla, reintenta el mismo workflow: reutiliza su borrador o verifica la release pública sin modificarla. Ante etiquetas duplicadas se detiene.

## Estructura de Drive esperada

El flujo de negocio crea/usa carpetas como:

- `Albaranes`
- `Facturas`
- `No procesado`
- `Informes - No tocar`
- Subcarpetas de informes y documentos procesados/no comparados.

El frontend intenta crear carpetas necesarias cuando faltan, según el flujo de subida y comparación.

## Pedidos de alimentación

La tarjeta **PEDIR** abre un catálogo con filtros de categoría y un campo de cantidad por producto. Los productos tienen proveedor y métrica (por ejemplo, `Kg`, `Litro` o `Unidad`). Desde la misma pantalla se pueden crear proveedores y productos.

Al preparar un pedido, Electron solicita al backend la creación de borradores internos, uno por proveedor y email de pedido. La pantalla de revisión muestra el contador `enviados/total`; cada borrador permite modificar destinatario, asunto y cuerpo. Pulsar **Enviar** en un borrador lo manda directamente con la cuenta Gmail de la sesión. Si el proveedor tiene nombre de contacto, el cuerpo inicial usa `Hola <nombre>,`.

## Funcionalidades futuras o reactivables

Estas funcionalidades se conservan, pero no forman parte del flujo activo por defecto. Antes de activarlas, revisar sus permisos, el contrato con el backend y realizar pruebas integradas con datos de prueba.

- **Monitor automático de Gmail para facturas:** conserva `startBillingMonitor` y `runBillingMonitorCycle` en `main.js`, junto con los endpoints `/gmail/*` del backend. Permanece desactivado y requiere pruebas con una cuenta Gmail autorizada antes de reactivarlo.
- **Escaneo automático de Drive `No procesado`:** se controla con `ENABLE_STARTUP_NO_PROCESADO_SCAN=true`. Revisa las carpetas de `No procesado`, procesa documentos y relanza comparaciones pendientes; por defecto permanece desactivado.
- **OCR local de Electron:** conserva el handler `ocr-document`, `performLocalOCR`, `getBinaryPaths` y el recurso `ocr/ocr.exe` configurado para el empaquetado Windows.
- **Comparación compleja por líneas:** la lógica permanece en `compareFacturaWithAlbaranes` y sus helpers. El flujo activo compara por totales; reactivarla requiere incorporar una selección de modo y revisar los emails de comparación.
- **Centros:** el flujo no se muestra en la interfaz de entrega porque todavía no está definido ni probado.
- **Borrado global:** no existe operación de limpieza global ni en la interfaz ni en la API del backend actualizado.
- **Comparación forzada manual desde UI:** la comparación programática de facturas pendientes se conserva, pero no hay botón manual en la interfaz.

No documentar estas funciones como activas sin reactivarlas y probarlas.

## Tests

### Progreso y recuperación de la cola

- La subida manual procesa cada documento hasta terminar antes de comenzar el siguiente. Los demás permanecen **En cola**; **Analizando** solo se muestra cuando el job devuelve `processing`. **Completado** indica que terminó el flujo del documento y **Error** conserva la incidencia. Se mantienen las fases auxiliares Subiendo, Comparando y Cancelado.
- El proceso principal guarda en `analysis-progress.json`, dentro del directorio `userData` de Electron, la ruta local, la subida a Drive, el identificador del job, el resultado del análisis y el estado. El registro está separado por backend, organización y usuario; no incluye tokens de sesión. Contiene datos documentales y debe protegerse como el resto de datos locales de la aplicación.
- Al volver a entrar, Electron verifica la sesión con el backend antes de abrir el panel y recuperar la cola. Si el backend rechaza la sesión con un 401, Electron borra las credenciales principales guardadas y muestra el inicio de sesión de Google.
- Se restauran las filas y se reanudan los documentos no terminales. Se reutilizan las subidas y resultados guardados; si hay un job sin resultado local, se consulta ese mismo job, sin enviar otro análisis. Los documentos Completado, Error o Cancelado no se relanzan automáticamente.
- En selecciones manuales nuevas se guarda el ID reservado de Drive **antes** de enviar el archivo. `Pendiente de reanudar` permite comprobar el mismo ID (también tras reiniciar); no volver a seleccionar el fichero. Hasta que Drive lo tenga debe mantenerse la copia local. `Drive confirmado` no significa `Completado`.
- **Reanudar todos** reintenta los documentos en estado `Pendiente de reanudar` sin tener que seleccionarlos. Si no hay ninguno disponible, el botón permanece desactivado.
- El análisis manual se solicita por referencia, con la misma clave de selección, sin subir otra copia del PDF. Un job existente se consulta, no se reemplaza; Electron acusa recibo después de guardar el resultado. Si se pierde una respuesta pagada antes de su guardado, el backend devuelve `DOCUMENT_COST_UNKNOWN`: requiere revisión, no otro intento automático. Una publicación o comparación con efectos inciertos requiere revisar el paso correspondiente.
- Este contrato requiere backend y cliente actualizados. No recupera por sí solo subidas históricas sin ID en la cola local, ni repara automáticamente documentos de una ejecución anterior. Las entradas heredadas no tienen las garantías del protocolo reservado.
- Desplegar también el backend de esta versión: `/auth/verify` devuelve `organizationId` para aislar la cola. No se permite cambiar de cuenta mientras hay documentos pendientes.

Pruebas seguras de estados, persistencia, aislamiento y recuperación (sin Google, IA ni PostgreSQL):

```bash
node --test test/analysisProgress.test.js
```

Test unitario seguro disponible:

```bash
npm run test:albaran-numbers
npm run test:document-order
npm run test:document-quality
```

Las zonas de subida de facturas y albaranes permanecen separadas. Una factura se intenta comparar al terminar su análisis; si faltan albaranes queda en `Facturas/No comparado`. Al analizar un albarán, PostgreSQL identifica exclusivamente las facturas que esperaban ese número y el frontend compara solo esas facturas; el reintento global de pendientes se conserva como fallback, no como paso automático de cada subida.

El aviso de faltantes usa `/email/send-deduped` con `comparison_mismatch` y la clave `{ invoiceId, notification: "missing_delivery_notes" }` dentro de la organización. La lista de faltantes no forma parte de la clave. Los barridos de pendientes y la recepción parcial de albaranes no generan estos avisos. El correo de comparación final conserva su propia clave.

Las notificaciones automáticas se registran y deduplican en PostgreSQL por organización. Por tanto, relanzar una comparación final con el mismo resultado no vuelve a enviar el mismo email, incluso desde otro equipo. Un error de Gmail se muestra en la cola, pero no bloquea el movimiento de documentos; el registro queda disponible para reintento en una ejecución posterior.

## Aislamiento y recuperación de archivos

Las dos ventanas usan `sandbox: true`, `contextIsolation: true` y `nodeIntegration: false`. La interfaz principal solo recibe operaciones concretas a través de `window.driveShare`; el diálogo de nueva carpeta no recibe esa API. El proceso principal comprueba ventana, marco, página y argumentos. La navegación está bloqueada y las URL de OAuth y de documentos tienen listas de destinos distintas.

Al seleccionar documentos, el proceso principal calcula SHA-256 y vincula la lectura al archivo, al trabajo y a la cuenta. El permiso persiste en el perfil de Electron, fuera de los datos de cola que puede actualizar la interfaz. No borres ese perfil para actualizar la aplicación. Durante un arrastre real, solo el preload usa `webUtils.getPathForFile` para autorizar documentos; la página recibe identificadores, no rutas. Las rutas antiguas guardadas por la página no otorgan permisos.

**Recuperar archivos pendientes** abre un selector múltiple. Se recuperan solo coincidencias de contenido inequívocas, aunque el archivo se haya renombrado. Seleccionar menos archivos o cancelar el diálogo no elimina entradas. No se asignan archivos por nombre; sin una huella previa, o si varias entradas o selecciones tienen la misma huella, el trabajo queda pendiente para revisión. Una reserva sin respuesta se consulta en Drive primero; un fallo de red no se interpreta como archivo ausente. Los jobs, resultados y subidas confirmadas no necesitan autorización local.

## Dependencias

La aplicación usa, entre otras:

- Electron
- electron-builder
- electron-updater
- axios
- electron-store
- electron-log

`lib/submitDocument.js` comparte el transporte multipart entre las subidas. `form-data` sigue siendo dependencia directa y bloqueada.

Revisar periódicamente:

```bash
npm audit
```

## Problemas frecuentes

### Sesión y diagnóstico sin credenciales (bloque 4)

El proceso principal conserva el comprobante de login; no se envía al navegador
ni al renderer. El callback y el canje son de un solo uso. Si el canje o la
rotación del refresh ya se confirmó en el servidor pero se perdió la respuesta,
iniciar sesión de nuevo con **la misma cuenta** y reanudar la cola existente.
No borrar el perfil ni crear otra reserva para intentar recuperar un token.
El polling usa `Authorization` y conserva `jobId`; un 401 sólo autoriza un nuevo
intento con credenciales verificadas. Un refresh revocado requiere nuevo login.

Los logs de aplicación (principal, updater y renderer) no deben incluir cuerpos
HTTP, argumentos IPC, errores de Axios/Google completos ni URLs OAuth. Para
soporte, reproducir con cuenta de prueba y compartir el evento y la hora,
no el perfil de Electron, las cabeceras o la URL de retorno del navegador.

### No conecta con backend local

Arranca el backend en `http://localhost:3000` y usa:

```bash
npm run start:local
```

### El build falla por recursos faltantes

Verifica que existen iconos, `assets/bin/win` y `ocr/ocr.exe`, o ajusta `package.json`/workflow para descargarlos antes del build.

### Las actualizaciones no aparecen

Comprueba el paso de publicación del workflow y que `latest.yml` se pueda descargar sin iniciar sesión desde la release en `JacoboBN/Desarrollada_BGO_Frontend`.
