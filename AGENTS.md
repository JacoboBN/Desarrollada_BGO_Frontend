# AGENTS.md - Frontend

Estas instrucciones aplican a `Frontend/` y complementan `../AGENTS.md`. Si las reglas de la raíz no se cargaron automáticamente (por ejemplo, al abrir solo Frontend), leerlas explícitamente antes de actuar. Ante una duda de seguridad, aplicar la restricción más conservadora. La descripción técnica es una referencia: contrastarla con código, scripts y README al intervenir en esos flujos.

## Contexto

- Aplicación de escritorio Electron para DriveShare.
- Archivo principal: `main.js`.
- Funcionalidad principal:
  - Login con Google mediante el backend.
  - Navegación, búsqueda y subida de archivos en Google Drive.
  - Envío de facturas/albaranes al backend para análisis IA asíncrono.
  - Polling y cancelación de jobs.
  - Creación de TXT de resumen en Drive.
  - Comparación de facturas y albaranes por totales.
  - Envío de emails mediante Gmail autenticado en backend.
  - Autoactualización con `electron-updater` y releases de GitHub.

## Estructura relevante

- `main.js`: proceso principal Electron y lógica de integración.
- `user.html`, `user.js`: interfaz y flujo de usuario.
- `lib/`: utilidades compartidas.
- `test/`: tests con el runner nativo de Node.
- `assets/`: iconos y binarios para empaquetado.
- `.github/workflows/release.yml`: workflow de release/build.
- `dist/`: artefactos generados; no editar como fuente de verdad.

## Comandos y límites de ejecución

| Comando | Condición |
|---|---|
| `npm run test:albaran-numbers` | Prueba unitaria de referencia; revisar el script si ha cambiado. |
| `npm run start:local` | Desarrollo Windows con `http://localhost:3000`; comprobar el aislamiento efectivo antes de arrancar. |
| `npm run start:prod` | Conecta a producción; no ejecutar sin autorización específica. |
| `npm ci` | Solo si es necesario, dentro del alcance autorizado; revisar scripts de instalación si procede. |
| `npm run build:win` | Empaquetado local cuando proceda; revisar scripts y opciones para confirmar que no publican ni disparan efectos externos. |

Un comando documentado no constituye una autorización para ejecutarlo.

También existen `build:mac` y `build:linux`, pero no asumir compatibilidad real fuera de Windows sin revisar recursos y empaquetado.

## Variables de entorno y backend local

- Electron no carga `.env` automáticamente salvo que se añada un cargador explícito; el código usa `process.env`.
- Variables relevantes:
  - `BACKEND_URL`: URL base del backend; si falta, se usa producción por defecto.
  - `ENABLE_REFRESH_TOKENS`.
  - `RESET_SESSION_ON_START`.
  - `DRIVE_UPLOAD_TIMEOUT_MS`.
  - `DRIVE_UPLOAD_CONCURRENCY`.
- `npm run start:local` define `BACKEND_URL=http://localhost:3000` usando sintaxis de Windows.
- Para desarrollo integrado, arrancar previamente el backend local en el puerto 3000 con su aislamiento verificado. Confirmar que `BACKEND_URL` efectivo apunta a ese backend antes de iniciar Electron; no recurrir a producción si falla. No usar cuentas, sesiones, carpetas ni datos reales del cliente en pruebas. Verificar si el arranque consulta actualizaciones o realiza otras operaciones externas.

## Contrato con backend

- Si se modifican rutas, payloads o respuestas del backend, revisar ambos componentes y coordinar cambios en la misma tarea cuando sea necesario. Mantener compatibilidad con el cliente instalado y prever que las actualizaciones de ambos componentes no sean simultáneas.
- Mantener el flujo de jobs: el backend devuelve `job_id` y Electron hace polling hasta `done`, `error` o `cancelled`.
- Conservar la terminología de negocio y el flujo actual de Drive/TXT salvo petición expresa de refactorización.

## Build y recursos

`electron-builder` espera los siguientes recursos:

```text
assets/icon.ico
assets/icon.icns
assets/icon.png
assets/bin/win/
ocr/ocr.exe
```

- Comprobar su existencia antes de depurar un fallo de `npm run build:win`.
- No editar manualmente contenido de `dist/`.
- La publicación y actualización automática se configuran mediante `electron-builder` y GitHub releases; conservar la coherencia entre tag y `package.json.version`. No cambiar versiones de distribución, crear tags/releases, publicar instaladores ni activar workflows de publicación sin autorización específica. Distinguir empaquetado local de publicación.
- Al tocar autoupdate, comprobar la coherencia del manifiesto `latest.yml`, sus artefactos y la verificación de integridad; no desactivar controles ni asumir que integridad equivale a firma del editor. No probar actualizaciones reales sobre el cliente sin autorización.

## Convenciones de código

- Usar JavaScript CommonJS (`require`, `module.exports`).
- No introducir React, Vue, Angular, Vite ni bundlers nuevos salvo petición explícita.
- Mantener la arquitectura Electron actual.
- Ser cuidadoso con `main.js`: concentra auth, Drive, uploads, IA, polling, email y auto-update.
- Preferir correcciones localizadas sobre rediseños globales de interfaz.
- No depender de dependencias transitivas: si el código requiere una librería directamente, declararla en `package.json` y actualizar el lockfile.

## Seguridad Electron

La documentación anterior indica que las dos ventanas usan `nodeIntegration: false`, `contextIsolation: true` y `sandbox: true`; verificar y preservar estas restricciones. Al modificar UI o seguridad:

- No abrir URLs externas sin validación.
- No insertar HTML no confiable sin sanitizar.
- Validar IPC, entradas de usuario, identidad/sesión y alcance de acceso a archivos y documentos.
- Mantener métodos específicos en el preload. Una ruta o un checkpoint de la cola no es una autorización de lectura. Ejecutar las pruebas de recuperación y de interfaz aislada antes de entregar.

## Flujos históricos o deshabilitados

No documentar ni tratar como activos sin revisarlos y probarlos:

- Monitor automático de Gmail para facturas.
- Escaneo automático de `No procesado` al iniciar.
- Comparación forzada manual desde UI.
- Secciones de UI comentadas o deshabilitadas.

## Validación y documentación

- Ejecutar `npm run test:albaran-numbers` al tocar esa lógica.
- Para cambios de comunicación con backend, validar con `npm run start:local` y backend local aislado y activo; si no se dispone de aislamiento, usar pruebas con mocks y declarar pendiente la validación integrada.
- Para cambios de empaquetado, validar `npm run build:win` cuando estén disponibles los recursos y se haya verificado que solo genera artefactos locales. Para cambios de autoupdate, usar fixtures o artefactos de prueba sin publicar.
- Actualizar `Frontend/README.md` si cambian scripts, variables de entorno, contrato de backend, recursos de build, release/autoupdate o funcionalidades activas.