const security = require('./lib/windowSecurity');
const {createAuthority,validId} = require('./lib/fileAuthority');
const { app, BrowserWindow, ipcMain, dialog, shell, Notification } = require('electron');
const { autoUpdater } = require('electron-updater');
const log = require('electron-log');
const path = require('path');
const Store = require('electron-store');
const axios = require('axios');
const submitDocument = require('./lib/submitDocument');
const fs = require('fs');
const crypto = require('crypto');
const { createAnalysisProgress, progressScope, queueStepForJob } = require('./lib/analysisProgress');
const { spawn } = require('child_process');
const {
  cleanAlbaranDisplayId,
  normalizeAlbaranNumberForMatch
} = require('./lib/albaranNumbers');
const {
  getMissingExpectedAlbaranes: findMissingExpectedAlbaranes
} = require('./lib/documentOrder');

const WATCH_SUBFOLDERS = ['Albaranes', 'Facturas'];
const WATCHED_EXTENSIONS = ['.pdf', '.jpg', '.jpeg', '.png', '.bmp', '.tiff', '.txt'];
const BILLING_EMAIL_ALLOWED_EXTENSIONS = ['.pdf', '.jpg', '.jpeg', '.png'];
const BILLING_POLL_INTERVAL_MS = 30000;
const BILLING_PROCESS_DELAY_MS = 3000;
const REPORTS_FOLDER_NAME = 'Informes - No tocar';
const REPORTS_SUBFOLDERS = {
  Albaranes: 'Albaranes-Informes',
  Facturas: 'Facturas-Informes'
};
const LAST_EMAIL_FILE_NAME = 'Ult_email.txt';

function readBooleanEnv(name) {
  const raw = process.env[name];
  if (raw === undefined) return null;
  const normalized = String(raw).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return null;
}

const useRefreshTokensFromEnv = readBooleanEnv('ENABLE_REFRESH_TOKENS');
const USE_REFRESH_TOKENS = useRefreshTokensFromEnv !== null
  ? useRefreshTokensFromEnv
  : (process.env.NODE_ENV === 'production' || app.isPackaged);
const RESET_SESSION_ON_START = readBooleanEnv('RESET_SESSION_ON_START') === true;
const ENABLE_STARTUP_NO_PROCESADO_SCAN = readBooleanEnv('ENABLE_STARTUP_NO_PROCESADO_SCAN') === true;

// Configurar logging para actualizaciones
log.transports.file.level = 'info';
// Updater messages and provider Error objects may contain URLs, headers or response bodies.
autoUpdater.logger = Object.fromEntries(['info','warn','error','debug'].map(level => [level,()=>log[level]('[Updater] '+level)]));
autoUpdater.autoDownload = true;

const updaterState = {
  status: 'idle',
  message: 'Comprobación de actualizaciones pendiente.',
  progress: null,
  currentVersion: app.getVersion(),
  availableVersion: null,
  downloadedVersion: null,
  updatedAt: new Date().toISOString()
};

function updateUpdaterState(patch = {}) {
  Object.assign(updaterState, patch, { updatedAt: new Date().toISOString() });
  emitToRenderer('updater-status', { ...updaterState });
}

// URL del backend: usa BACKEND_URL si se define; si no, mantiene producción por defecto.
const DEFAULT_BACKEND_URL = 'https://desarrollada-bgo-backend.onrender.com';
const BACKEND_URL = process.env.BACKEND_URL || DEFAULT_BACKEND_URL;
const DEFAULT_TIMEOUT_MS = 20000;
const DRIVE_UPLOAD_TIMEOUT_MS = Number(process.env.DRIVE_UPLOAD_TIMEOUT_MS || 180000);
const DRIVE_UPLOAD_CONCURRENCY = Math.max(1, Number(process.env.DRIVE_UPLOAD_CONCURRENCY || 3) || 3);
const OCR_RETRY_ATTEMPTS = 2;
const OCR_RETRY_DELAY_MS = 2000;
const DEFAULT_RETRY_BASE_DELAY_MS = 800;
const DEFAULT_RETRY_MAX_DELAY_MS = 15000;

// Polling de jobs asíncronos
const JOB_POLL_INTERVAL_MS = 2000;   // cada 2 s
// El backend limita globalmente los análisis pesados, por lo que un job puede esperar en cola.
// Ampliar el polling no retiene otra copia del PDF: aquí solo se conserva el identificador del job.
const JOB_POLL_MAX_ATTEMPTS = 900;   // máx ~30 minutos

// Cancelación de items de cola desde el renderer
const pendingCancellations = new Set(); // queueId → pendiente de cancelar
const sendingReservedFiles = new Map(); // scoped selection -> AbortController during HTTP upload
const activeJobsByQueueId = new Map();  // queueId → { jobId }

const ANALYZE_ENDPOINTS = {
  albaran: '/analyze/document/albaran/file',
  factura: '/analyze/document/factura/file',
  auto: '/analyze/document/auto/file'
};

const MAIN_LOG_PREFIX = '[Frontend-Main]';

function serializeError(error) {
  return {status:Number.isInteger(error?.response?.status)?error.response.status:undefined};
}

function mainLog(level = 'info', message = '', data = undefined) {
  const normalizedLevel = String(level || '').toLowerCase();
  if (normalizedLevel !== 'error') {
    return;
  }

  const method = 'error';
  const timestamp = new Date().toISOString();
  const text = `${MAIN_LOG_PREFIX} ${timestamp} ${message}`;

  const details = {};
  if (Number.isFinite(data?.durationMs)) details.durationMs=data.durationMs;
  if (Number.isInteger(data?.status)) details.status=data.status;
  log[method](text, details);
}

const originalIpcMainHandle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, listener) => {
  mainLog('info', 'IPC handler:registered', { channel });

  return originalIpcMainHandle(channel, async (event, ...args) => {
    if (!security.trusted(event,mainWindow)) throw Error('Emisor IPC no autorizado');
    require('./lib/ipcContract').validate(channel,args);
    const startedAt = Date.now();
    mainLog('info', 'IPC call:start', {
      channel,
      argumentCount: args.length
    });

    try {
      const result = await listener(event, ...args);
      mainLog('info', 'IPC call:ok', {
        channel,
        durationMs: Date.now() - startedAt
      });
      return {ok:true,value:result};
    } catch (error) {
      mainLog('error', 'IPC call:error', {
        channel,
        durationMs: Date.now() - startedAt,
        error: serializeError(error)
      });
      // Electron logs rejected handlers (including stacks) independently of
      // electron-log. Deliver expected failures as data; preload rethrows.
      return {ok:false,recoverable:isRecoverableDocumentError(error),message:error instanceof Error ? error.message : 'Operación fallida'};
    }
  });
};

axios.interceptors.request.use(
  (config) => {
    const method = (config.method || 'get').toUpperCase();
    // mainLog('info', 'HTTP request:start', {
    //   method,
    //   url: config.url,
    //   timeout: config.timeout,
    //   hasData: Boolean(config.data)
    // });
    config.metadata = { startedAt: Date.now() };
    return config;
  },
  (error) => {
    mainLog('error', 'HTTP request:interceptor-error', serializeError(error));
    return Promise.reject(error);
  }
);

axios.interceptors.response.use(
  (response) => {
    const startedAt = response?.config?.metadata?.startedAt || Date.now();
    const durationMs = Date.now() - startedAt;
    mainLog('info', 'HTTP request:ok', {
      method: (response?.config?.method || 'get').toUpperCase(),
      url: response?.config?.url,
      status: response?.status,
      durationMs
    });
    return response;
  },
  (error) => {
    const startedAt = error?.config?.metadata?.startedAt || Date.now();
    const durationMs = Date.now() - startedAt;
    mainLog('error', 'HTTP request:error', {
      method: (error?.config?.method || 'get').toUpperCase(),
      url: error?.config?.url,
      durationMs,
      error: serializeError(error)
    });
    return Promise.reject(error);
  }
);

process.on('uncaughtException', (error) => {
  mainLog('error', 'uncaughtException', serializeError(error));
});

process.on('unhandledRejection', (reason) => {
  mainLog('error', 'unhandledRejection', {
    reason: serializeError(reason) || reason
  });
});

function normalizeDocumentType(value) {
  const normalized = (value || '').toString().toLowerCase();
  if (normalized === 'auto') return 'auto';
  if (normalized.includes('factura')) return 'factura';
  return 'albaran';
}

function calculateFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

function getLocalFileSize(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() ? stat.size : null;
  } catch {
    return null;
  }
}

async function buildLocalFileHashMeta(filePath, originalName = '', mimeType = '') {
  return {
    fileSha256: await calculateFileSha256(filePath),
    fileSize: getLocalFileSize(filePath),
    originalName: originalName || path.basename(filePath),
    mimeType: mimeType || ''
  };
}

function sanitizeFileName(name) {
  return String(name || '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .trim();
}

function extractAnalysisSections(analysisText) {
  if (!analysisText) return null;
  const text = analysisText.toString();
  const markerArticulosFactura = '=== ARTÍCULOS POR ALBARÁN (JSON Lines) ===';
  const markerArticulosAlbaran = '=== ARTÍCULOS (JSON Lines) ===';
  const markerResumenFactura = '=== RESUMEN FACTURA (JSON) ===';
  const markerResumenAlbaran = '=== RESUMEN ALBARÁN (JSON) ===';

  const isFactura = text.includes(markerResumenFactura) || text.includes(markerArticulosFactura);
  const articulosMarker = isFactura ? markerArticulosFactura : markerArticulosAlbaran;
  const resumenMarker = isFactura ? markerResumenFactura : markerResumenAlbaran;

  if (!text.includes(articulosMarker) || !text.includes(resumenMarker)) {
    return null;
  }

  const articulosSplit = text.split(articulosMarker);
  if (articulosSplit.length < 2) return null;
  const afterArticulos = articulosSplit[1];
  const resumenSplit = afterArticulos.split(resumenMarker);
  if (resumenSplit.length < 2) return null;

  return {
    articulosRaw: resumenSplit[0].trim(),
    resumenRaw: resumenSplit[1].trim(),
    isFactura
  };
}

function normalizeArticleName(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function buildAlbaranFileBaseCandidates(albaranNum) {
  const raw = String(albaranNum || '').trim();
  if (!raw) return [];

  const candidates = [
    raw,
    sanitizeFileName(raw),
    raw.replace(/[\\/]+/g, '_'),
    raw.replace(/[\\/]+/g, '-'),
    raw.replace(/[\\/\s]+/g, '_'),
    raw.replace(/[\\/\s]+/g, '')
  ];

  return [...new Set(candidates.map(item => String(item || '').trim()).filter(Boolean))];
}

function stripAlbTxtSuffix(fileName = '') {
  return String(fileName || '').replace(/alb\.txt$/i, '').trim();
}

function resolveAlbaranTxtFile(albaranNum, files = []) {
  const candidates = buildAlbaranFileBaseCandidates(albaranNum);
  const normalizedCandidates = new Set(candidates.map(normalizeAlbaranNumberForMatch).filter(Boolean));

  const txtFiles = (Array.isArray(files) ? files : [])
    .filter(file => /alb\.txt$/i.test(file?.name || ''))
    .filter(file => !/^total/i.test(String(file?.name || '').trim()));

  for (const file of txtFiles) {
    const base = stripAlbTxtSuffix(file.name || '');
    const normalizedBase = normalizeAlbaranNumberForMatch(base);
    if (normalizedBase && normalizedCandidates.has(normalizedBase)) {
      return file;
    }
  }

  return null;
}

function resolveTotalAlbaranTxtFile(albaranNum, files = []) {
  const candidates = buildAlbaranFileBaseCandidates(albaranNum);
  const normalizedCandidates = new Set(candidates.map(normalizeAlbaranNumberForMatch).filter(Boolean));

  const totalFiles = (Array.isArray(files) ? files : [])
    .filter(file => /^total/i.test(String(file?.name || '').trim()))
    .filter(file => /alb\.txt$/i.test(file?.name || ''));

  for (const file of totalFiles) {
    const name = String(file?.name || '').trim();
    const withoutPrefix = name.replace(/^total/i, '');
    const base = stripAlbTxtSuffix(withoutPrefix);
    const normalizedBase = normalizeAlbaranNumberForMatch(base);
    if (normalizedBase && normalizedCandidates.has(normalizedBase)) {
      return file;
    }
  }

  return null;
}

function parseJsonLines(text) {
  if (!text) return [];
  return text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => {
      try {
        return JSON.parse(line);
      } catch (e) {
        return null;
      }
    })
    .filter(Boolean);
}

function appendSourceToJsonLines(text, sourceFileName) {
  if (!text) return text;
  const lines = text.split(/\r?\n/);
  const updated = lines.map(line => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    try {
      const obj = JSON.parse(trimmed);
      obj.source_file = sourceFileName || null;
      return JSON.stringify(obj);
    } catch (e) {
      return line;
    }
  });
  return updated.join('\n');
}

function appendSourceToJsonObject(text, sourceFileName) {
  if (!text) return text;
  try {
    const obj = JSON.parse(text.trim());
    obj.source_file = sourceFileName || null;
    return JSON.stringify(obj);
  } catch (e) {
    return text;
  }
}

function parseFacturaAnalysis(analysisText) {
  const sections = extractAnalysisSections(analysisText);
  if (!sections || !sections.isFactura) return null;

  const articulos = parseJsonLines(sections.articulosRaw);
  const resumenLine = sections.resumenRaw.split(/\r?\n/).find(line => line.trim());
  let resumenObj = null;
  if (resumenLine) {
    try {
      resumenObj = JSON.parse(resumenLine);
    } catch (e) {
      resumenObj = null;
    }
  }

  let albaranNumbers = Array.isArray(resumenObj?.num_albaran) ? resumenObj.num_albaran : [];
  if (!albaranNumbers.length) {
    albaranNumbers = [...new Set(articulos.map(item => item.num_albaran).filter(Boolean))];
  }

  albaranNumbers = [...new Set(
    albaranNumbers
      .map(cleanAlbaranDisplayId)
      .filter(Boolean)
  )];

  return {
    articulos,
    resumen: resumenObj,
    albaranNumbers
  };
}

function buildFacturaTotalsByAlbaran(parsedFactura = null) {
  // ANTES: se sumaban los "importe" de parsedFactura.articulos agrupados por
  // num_albaran (el backend mandaba líneas). Ahora el backend ya no manda
  // líneas (JSON reducido a solo totales), así que el total por cada albarán
  // dentro de la factura viene directamente en resumen.albaranes, calculado
  // en servidor (leído o, si hacía falta, derivado por IVA/subtotal). Es más
  // fiable que sumar líneas, porque no arrastra errores de OCR línea a línea.
  const totals = new Map();
  const albaranes = Array.isArray(parsedFactura?.resumen?.albaranes) ? parsedFactura.resumen.albaranes : [];

  albaranes.forEach((item) => {
    const normalizedNum = normalizeAlbaranNumberForMatch(item?.num_albaran);
    if (!normalizedNum) return;

    totals.set(normalizedNum, {
      totalSinIva: parseComparableNumber(item?.total_sin_iva),
      totalConIva: parseComparableNumber(item?.total),
      totalEstimado: Boolean(item?.total_estimado) || isTotalFallbackFlagEnabled(item?.total_calculado_por_suma),
      totalFallbackWarning: item?.total_fallback_warning || null
    });
  });

  return totals;
}

function getFacturaReferenceForEmail(analysisText, fallback = 'XX') {
  const parsed = parseFacturaAnalysis(analysisText);
  const facturaNum = parsed?.resumen?.num_factura;
  if (facturaNum && facturaNum !== 'NaN') {
    return sanitizeFileName(facturaNum);
  }

  const fallbackBase = path.basename(String(fallback || 'XX'), path.extname(String(fallback || '')));
  return sanitizeFileName(fallbackBase || 'XX');
}

function normalizeConfidenceToPercent(rawConfidence) {
  const value = Number(rawConfidence);
  if (!Number.isFinite(value)) return null;

  if (value >= 0 && value <= 1) {
    return value * 100;
  }

  if (value >= 0 && value <= 100) {
    return value;
  }

  return null;
}

function buildModelConfidenceEmailLines(analysisText) {
  const parsed = parseFacturaAnalysis(analysisText);
  const confidencePercent = normalizeConfidenceToPercent(parsed?.resumen?.confidence);

  if (confidencePercent === null) {
    return ['Seguridad del modelo: No disponible'];
  }

  const roundedPercent = Math.round(confidencePercent * 10) / 10;
  const lines = [`Seguridad del modelo: ${roundedPercent}%`];

  if (confidencePercent < 70) {
    lines.push('⚠️ CUIDADO: baja seguridad del modelo (< 70%).');
  }

  return lines;
}

function extractModelConfidenceValue(analysisText) {
  const parsed = parseFacturaAnalysis(analysisText);
  const value = Number(parsed?.resumen?.confidence);
  if (!Number.isFinite(value)) return null;
  if (value >= 0 && value <= 1) return value;
  if (value >= 0 && value <= 100) return value / 100;
  return null;
}

function getIssueCountByAlbaran(compareResult = {}) {
  const counts = new Map();
  const issues = Array.isArray(compareResult?.issues) ? compareResult.issues : [];
  let currentAlbaran = null;

  for (const raw of issues) {
    const line = String(raw || '').trim();
    const headerMatch = line.match(/^Albar[aá]n\s+(.+?):$/i);
    if (headerMatch) {
      currentAlbaran = String(headerMatch[1] || '').trim() || null;
      if (currentAlbaran && !counts.has(currentAlbaran)) {
        counts.set(currentAlbaran, 0);
      }
      continue;
    }

    if (currentAlbaran && line.startsWith('-')) {
      counts.set(currentAlbaran, (counts.get(currentAlbaran) || 0) + 1);
    }
  }

  if (!counts.size) {
    const fallback = Array.isArray(compareResult?.incongruentAlbaranes)
      ? compareResult.incongruentAlbaranes
      : [];
    fallback.forEach((num) => counts.set(String(num || '').trim(), 1));
  }

  return counts;
}

function normalizeIssueDetail(rawLine = '') {
  return String(rawLine || '').replace(/^\-\s*/, '').trim();
}

function isArticleNotFoundIssue(issueDetail = '') {
  const detail = String(issueDetail || '');
  return /art[ií]culo/i.test(detail) && /no encontrado/i.test(detail);
}

function isZeroComparisonIssue(issueDetail = '') {
  const detail = String(issueDetail || '');
  if (!/^Cantidad distinta para|^Importe distinto para/i.test(detail)) {
    return false;
  }

  const match = detail.match(/factura=([-+]?\d*\.?\d+),\s*albar[aá]n=([-+]?\d*\.?\d+)/i);
  if (!match) return false;

  const facturaValue = Number(match[1]);
  const albaranValue = Number(match[2]);
  if (!Number.isFinite(facturaValue) || !Number.isFinite(albaranValue)) {
    return false;
  }

  return Math.abs(facturaValue) < 1e-9 || Math.abs(albaranValue) < 1e-9;
}

function evaluateEmptyUploadPattern(compareResult = {}) {
  const issues = Array.isArray(compareResult?.issues) ? compareResult.issues : [];
  const detailedIssues = issues
    .map(line => String(line || '').trim())
    .filter(line => line.startsWith('-'))
    .map(normalizeIssueDetail)
    .filter(Boolean);

  if (!detailedIssues.length) {
    return {
      shouldWarnEmptyUpload: false,
      detailedIssueCount: 0,
      suspiciousIssueCount: 0
    };
  }

  const suspiciousIssueCount = detailedIssues.filter((issue) => (
    isArticleNotFoundIssue(issue) || isZeroComparisonIssue(issue)
  )).length;

  return {
    shouldWarnEmptyUpload: detailedIssues.length > 8 && suspiciousIssueCount === detailedIssues.length,
    detailedIssueCount: detailedIssues.length,
    suspiciousIssueCount
  };
}

function buildPrimaryEmailIssueLines(compareResult = {}, severeAlbaranes = []) {
  const severeSet = new Set((Array.isArray(severeAlbaranes) ? severeAlbaranes : []).map(num => String(num || '').trim()));
  const sourceIssues = Array.isArray(compareResult?.issues) ? compareResult.issues : [];
  const normalizedIssues = [];
  let currentIsSevere = false;

  for (const rawLine of sourceIssues) {
    const line = String(rawLine || '').trim();
    const headerMatch = line.match(/^Albar[aá]n\s+(.+?):$/i);

    if (headerMatch) {
      const currentAlbaran = String(headerMatch[1] || '').trim();
      currentIsSevere = severeSet.has(currentAlbaran);
      normalizedIssues.push(line);
      if (currentIsSevere) {
        normalizedIssues.push('- REVISAR EL EMAIL IMPORTANTE');
      }
      continue;
    }

    if (currentIsSevere && line.startsWith('-')) {
      continue;
    }

    normalizedIssues.push(line);
  }

  return normalizedIssues;
}

function buildCriticalAlertContext(compareResult = {}, analysisText = '') {
  const confidence = extractModelConfidenceValue(analysisText);
  const lowConfidence = confidence !== null && confidence < 0.75;
  const issuesByAlbaran = getIssueCountByAlbaran(compareResult);
  const severeAlbaranes = Array.from(issuesByAlbaran.entries())
    .filter(([, issueCount]) => issueCount > 6)
    .map(([albaranNum]) => albaranNum);
  const emptyUploadPattern = evaluateEmptyUploadPattern(compareResult);

  return {
    shouldSend: lowConfidence || severeAlbaranes.length > 0,
    lowConfidence,
    confidence,
    severeAlbaranes,
    emptyUploadPattern
  };
}

function extractExtractionWarningsFromAnalysis(analysisText) {
  if (!analysisText) return [];
  const marker = '=== EXTRACTION WARNINGS (JSON) ===';
  const text = analysisText.toString();
  if (!text.includes(marker)) return [];

  const afterMarker = text.split(marker)[1] || '';
  const firstLine = afterMarker
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(Boolean);

  if (!firstLine) return [];

  try {
    const parsed = JSON.parse(firstLine);
    return Array.isArray(parsed)
      ? parsed.map(item => String(item || '').trim()).filter(Boolean)
      : [];
  } catch {
    return [];
  }
}

function buildExtractionWarningsEmailLines(analysisText) {
  const warnings = extractExtractionWarningsFromAnalysis(analysisText);
  if (!warnings.length) {
    return ['Warnings de extracción: ninguno'];
  }

  return [
    `Warnings de extracción (${warnings.length}):`,
    ...warnings.map(w => `- ${w}`)
  ];
}

function buildIANotesEmailLines(analysisText) {
  const warnings = extractExtractionWarningsFromAnalysis(analysisText);
  if (!warnings.length) return [];

  return [
    `Notas IA (${warnings.length}):`,
    ...warnings.map((warning) => `- ${warning}`)
  ];
}

function isTotalFallbackFlagEnabled(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return normalized === 'sí'
    || normalized === 'si'
    || normalized === 'true'
    || normalized === '1'
    || normalized === 'yes';
}

function buildTotalFallbackWarningLabel(docType = 'documento') {
  const normalized = String(docType || '').toLowerCase().includes('factura') ? 'factura' : 'albarán';
  return `El total de ${normalized} ha sido hecho sumando todos los importes, se recomienda comprobación manual.`;
}

function getTotalFallbackInfoFromResumen(resumen = {}, docType = 'documento') {
  const used = isTotalFallbackFlagEnabled(resumen?.total_calculado_por_suma);
  if (!used) {
    return { used: false, warning: null, totalSumado: null };
  }

  const fallbackWarning = String(resumen?.total_fallback_warning || '').trim();
  return {
    used: true,
    warning: fallbackWarning && fallbackWarning !== 'No'
      ? fallbackWarning
      : buildTotalFallbackWarningLabel(docType),
    totalSumado: parseComparableNumber(resumen?.total_sumado)
  };
}

function buildTotalFallbackEmailLines(compareResult = {}) {
  const warnings = Array.isArray(compareResult?.totalFallbackWarnings)
    ? compareResult.totalFallbackWarnings
    : [];
  const uniqueWarnings = [...new Set(
    warnings
      .map((line) => String(line || '').trim())
      .filter(Boolean)
  )];

  if (!uniqueWarnings.length) return [];
  return [
    '⚠️ AVISO DE TOTAL CALCULADO POR SUMA:',
    ...uniqueWarnings.map((warning) => `- ${warning}`)
  ];
}

function buildTotalFallbackEmailHtml(compareResult = {}) {
  const lines = buildTotalFallbackEmailLines(compareResult).slice(1);
  if (!lines.length) return '';

  return `
    <div style="background:#fff7e6; border:1px solid #ffd591; border-radius:8px; padding:12px; margin:12px 0; color:#5f3b00;">
      <p style="margin:0 0 6px;"><strong>⚠️ Aviso de total calculado por suma</strong></p>
      <ul style="margin:0; padding-left:18px;">${lines.map((line) => `<li>${escapeHtml(String(line).replace(/^\-\s*/, ''))}</li>`).join('')}</ul>
    </div>
  `;
}

function buildAlbaranTotalsComparisonLines(compareResult = {}, facturaFileName = '') {
  const rows = Array.isArray(compareResult?.albaranTotalsComparison)
    ? compareResult.albaranTotalsComparison
    : [];

  if (!rows.length) {
    return ['- No disponible'];
  }

  return rows.map((row) => {
    const num = row?.albaranNum || 'N/A';
    const totalFacturaSinIva = formatAmountEuro(row?.totalFacturaSinIva);
    const totalFacturaConIva = formatAmountEuro(row?.totalFacturaConIva);
    const totalDetectadoSinIva = formatAmountEuro(row?.totalAlbaranDetectadoSinIva);
    const totalDetectadoConIva = formatAmountEuro(row?.totalAlbaranDetectadoConIva);
    const albaranSource = row?.albaranSourceFileName || 'No disponible';
    const facturaSource = facturaFileName || 'No disponible';
    return `- Albarán ${num}: albarán_sin_iva=${totalDetectadoSinIva} | albarán_con_iva=${totalDetectadoConIva} (archivo_albarán=${albaranSource}) | factura_sin_iva=${totalFacturaSinIva} | factura_con_iva=${totalFacturaConIva} (archivo_factura=${facturaSource})`;
  });
}

function formatAlbaranTotalComparisonLineHtml(line = '') {
  const cleaned = String(line || '').replace(/^\-\s*/, '').trim();
  const match = cleaned.match(/^Albar[aá]n\s+(.+?):\s*albar[aá]n_sin_iva=(.+?)\s*\|\s*albar[aá]n_con_iva=(.+?)\s*\(archivo_albar[aá]n=(.+?)\)\s*\|\s*factura_sin_iva=(.+?)\s*\|\s*factura_con_iva=(.+?)\s*\(archivo_factura=(.+?)\)$/i);
  if (!match) return escapeHtml(cleaned);

  const [, num, albSinIva, albConIva, albaranSource, facSinIva, facConIva, facturaSource] = match;
  return `Albarán <strong>${escapeHtml(num)}</strong>: albarán sin IVA=<strong>${escapeHtml(albSinIva)}</strong> | albarán con IVA=<strong>${escapeHtml(albConIva)}</strong> (<strong>${escapeHtml(albaranSource)}</strong>) | factura sin IVA=<strong>${escapeHtml(facSinIva)}</strong> | factura con IVA=<strong>${escapeHtml(facConIva)}</strong> (<strong>${escapeHtml(facturaSource)}</strong>)`;
}

function getComparedAlbaranesLabel(compareResult = {}) {
  const fromExpected = Array.isArray(compareResult?.expectedAlbaranes)
    ? compareResult.expectedAlbaranes
    : [];
  const fromMatched = Array.isArray(compareResult?.matchedAlbaranes)
    ? compareResult.matchedAlbaranes
    : [];

  const source = fromExpected.length ? fromExpected : fromMatched;
  const normalized = source
    .map((value) => String(value || '').trim())
    .filter(Boolean);

  return normalized.length ? normalized.join(', ') : 'N/A';
}

function buildDriveFileLink(fileId) {
  if (!fileId) return null;
  return `https://drive.google.com/file/d/${fileId}/view`;
}

function escapeHtml(value = '') {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildCongruentAlbaranesSummary(compareResult = {}) {
  const docs = Array.isArray(compareResult?.congruentAlbaranDocs)
    ? compareResult.congruentAlbaranDocs
    : [];

  if (docs.length) {
    return docs.map((doc) => {
      const num = doc?.albaranNum || 'N/A';
      const fileName = doc?.fileName || 'Nombre no disponible';
      const totalDetectedLabel = formatAmountEuro(doc?.totalDetected);
      return `- Albarán ${num}: ${fileName} (total detectado: ${totalDetectedLabel})`;
    });
  }

  const matched = Array.isArray(compareResult?.matchedAlbaranes)
    ? compareResult.matchedAlbaranes
    : [];
  const incongruent = new Set(
    (Array.isArray(compareResult?.incongruentAlbaranes) ? compareResult.incongruentAlbaranes : [])
      .map((num) => String(num || '').trim())
      .filter(Boolean)
  );

  const congruentNums = matched
    .map((num) => String(num || '').trim())
    .filter((num) => num && !incongruent.has(num));

  if (!congruentNums.length) {
    return ['- No disponible'];
  }

  return congruentNums.map((num) => `- Albarán ${num}: nombre no disponible (total detectado: No disponible)`);
}

function buildIncongruentAlbaranesLinks(compareResult = {}) {
  const docs = Array.isArray(compareResult?.incongruentAlbaranDocs)
    ? compareResult.incongruentAlbaranDocs
    : [];
  if (docs.length) {
    return docs.map((doc) => {
      const num = doc?.albaranNum || 'N/A';
      const fileName = doc?.fileName || 'Nombre no disponible';
      const totalDetectedLabel = formatAmountEuro(doc?.totalDetected);
      const url = doc?.url || buildDriveFileLink(doc?.fileId) || 'No disponible';
      return `- Albarán ${num} (${fileName}, total detectado: ${totalDetectedLabel}): ${url}`;
    });
  }

  const nums = Array.isArray(compareResult?.incongruentAlbaranes)
    ? compareResult.incongruentAlbaranes
    : [];
  if (!nums.length) {
    return ['- No disponible'];
  }

  return nums.map((num) => `- Albarán ${num} (nombre no disponible, total detectado: No disponible): link no disponible`);
}

function formatIncongruentAlbaranLineHtml(line = '') {
  const cleaned = String(line || '').replace(/^\-\s*/, '').trim();
  const match = cleaned.match(/^Albar[aá]n\s+(.+?)\s+\((.+?)\):\s*(.+)$/i);
  if (!match) return escapeHtml(cleaned);

  const [, num, fileName, urlRaw] = match;
  const safeNum = escapeHtml(num);
  const safeName = escapeHtml(fileName);
  const safeUrl = escapeHtml(urlRaw);
  const hasLink = /^https?:\/\//i.test(String(urlRaw || '').trim());
  const urlHtml = hasLink ? `<a href="${safeUrl}">Abrir en Drive</a>` : safeUrl;

  return `Albarán <strong>${safeNum}</strong> (<strong>${safeName}</strong>): ${urlHtml}`;
}

function formatCongruentAlbaranLineHtml(line = '') {
  const cleaned = String(line || '').replace(/^\-\s*/, '').trim();
  const match = cleaned.match(/^Albar[aá]n\s+(.+?):\s*(.+)$/i);
  if (!match) return escapeHtml(cleaned);

  const [, num, fileName] = match;
  return `Albarán <strong>${escapeHtml(num)}</strong>: <strong>${escapeHtml(fileName)}</strong>`;
}

function toHtmlList(lines = [], formatter = (line) => escapeHtml(line), emptyText = 'No disponible') {
  if (!Array.isArray(lines) || !lines.length) {
    return `<li>${escapeHtml(emptyText)}</li>`;
  }

  return lines
    .map((line) => `<li>${formatter(line)}</li>`)
    .join('');
}

function buildComparisonEmailPayload({
  compareResult = {},
  fileName = 'Factura',
  facturaRef = 'XX',
  albaranesLabel = 'N/A',
  facturaTotalLabel = 'No disponible',
  albaranesTotalLabel = 'No disponible',
  facturaDriveLink = null,
  iaNotesLines = []
} = {}) {
  const incongruentAlbaranLinks = buildIncongruentAlbaranesLinks(compareResult);
  const congruentAlbaranSummary = buildCongruentAlbaranesSummary(compareResult);
  const totalsByAlbaranLines = buildAlbaranTotalsComparisonLines(compareResult, fileName || '');
  const compareMessage = addEuroSymbolToAmounts(compareResult.message || 'Se encontraron incongruencias.');

  const htmlIncongruentLinks = toHtmlList(
    incongruentAlbaranLinks,
    formatIncongruentAlbaranLineHtml,
    'No disponible'
  );
  const htmlCongruentSummary = toHtmlList(
    congruentAlbaranSummary,
    formatCongruentAlbaranLineHtml,
    'No disponible'
  );
  const htmlTotalsByAlbaran = toHtmlList(
    totalsByAlbaranLines,
    formatAlbaranTotalComparisonLineHtml,
    'No disponible'
  );
  const totalFallbackEmailLines = buildTotalFallbackEmailLines(compareResult);
  const totalFallbackEmailHtml = buildTotalFallbackEmailHtml(compareResult);
  const normalizedIaNotes = Array.isArray(iaNotesLines) ? iaNotesLines.filter(Boolean) : [];
  const htmlIaNotes = normalizedIaNotes.length
    ? `<h3 style="margin:14px 0 8px; font-size:15px;">🧠 Notas IA</h3><ul style="margin-top:0;">${normalizedIaNotes.map((line) => `<li>${escapeHtml(String(line).replace(/^\-\s*/, ''))}</li>`).join('')}</ul>`
    : '';

  if (!compareResult?.ok) {
    return {
      subject: `⚠️ ${fileName || 'Factura'} Incongruencias encontradas en factura ${facturaRef}`,
      text: [
        'ALERTA DE COMPARACIÓN: FACTURA CON INCONGRUENCIAS',
        '',
        `Factura comparada: ${facturaRef}`,
        `Nombre archivo factura: ${fileName || 'N/A'}`,
        `Albaranes comparados: ${albaranesLabel}`,
        `Total factura: ${facturaTotalLabel}`,
        `Total albaranes: ${albaranesTotalLabel}`,
        ...(totalFallbackEmailLines.length ? ['', ...totalFallbackEmailLines] : []),
        '',
        '=== TOTALES POR ALBARÁN (CON ARCHIVOS ORIGEN) ===',
        ...totalsByAlbaranLines,
        '',
        '=== FACTURA ORIGINAL ===',
        `Link factura original: ${facturaDriveLink || 'No disponible'}`,
        '',
        '=== ALBARANES CON INCONGRUENCIAS (número y nombre) ===',
        'Links albaranes con incongruencias:',
        ...incongruentAlbaranLinks,
        '',
        '=== ALBARANES CORRECTOS (número y nombre) ===',
        'Albaranes correctos (número y nombre guardado):',
        ...congruentAlbaranSummary,
        '',
        '=== RESUMEN DE COMPARACIÓN ===',
        compareMessage,
        ...(normalizedIaNotes.length ? ['', '=== NOTAS IA ===', ...normalizedIaNotes] : []),
      ].join('\n'),
      html: `
        <div style="font-family: Arial, sans-serif; color: #222; line-height: 1.5; max-width: 760px;">
          <h2 style="margin: 0 0 12px; color: #8a1c1c;">⚠️ <strong>Incongruencias encontradas</strong></h2>

          <div style="background:#f8f9fb; border:1px solid #e6e9ef; border-radius:8px; padding:12px; margin-bottom:12px;">
            <p style="margin:0 0 6px;"><strong>Factura comparada:</strong> <strong>${escapeHtml(facturaRef)}</strong></p>
            <p style="margin:0 0 6px;"><strong>Nombre archivo factura:</strong> <strong>${escapeHtml(fileName || 'N/A')}</strong></p>
            <p style="margin:0 0 6px;"><strong>Albaranes comparados:</strong> <strong>${escapeHtml(albaranesLabel)}</strong></p>
            <p style="margin:0 0 6px;"><strong>Total factura:</strong> <strong>${escapeHtml(facturaTotalLabel)}</strong></p>
            <p style="margin:0;"><strong>Total albaranes:</strong> <strong>${escapeHtml(albaranesTotalLabel)}</strong></p>
          </div>

          ${totalFallbackEmailHtml}

          <div style="margin: 14px 0;">
            <h3 style="margin:0 0 8px; font-size:15px;">📄 Factura original</h3>
            <p style="margin:0;">${facturaDriveLink ? `<a href="${escapeHtml(facturaDriveLink)}">Abrir factura en Drive</a>` : 'No disponible'}</p>
          </div>

          <h3 style="margin:14px 0 8px; font-size:15px;">📊 Totales por albarán (con archivos origen)</h3>
          <ul style="margin-top:0;">${htmlTotalsByAlbaran}</ul>

          <hr style="border:none; border-top:1px solid #eceff3; margin:16px 0;" />

          <h3 style="margin:0 0 8px; font-size:15px;">❌ Albaranes con incongruencias</h3>
          <ul style="margin-top:0;">${htmlIncongruentLinks}</ul>

          <h3 style="margin:14px 0 8px; font-size:15px;">✅ Albaranes correctos</h3>
          <ul style="margin-top:0;">${htmlCongruentSummary}</ul>

          <div style="margin: 14px 0;">
            <h3 style="margin:0 0 8px; font-size:15px;">📌 Resumen</h3>
            <p style="margin:0;">${escapeHtml(compareMessage)}</p>
          </div>
          ${htmlIaNotes}
        </div>
      `
    };
  }

  return {
    subject: `✅ ${fileName || 'Factura'} Sin incongruencias en factura ${facturaRef}`,
    text: [
      'VALIDACIÓN COMPLETADA: FACTURA CORRECTA',
      '',
      `Factura comparada: ${facturaRef}`,
      `Nombre archivo factura: ${fileName || 'N/A'}`,
      `Albaranes comparados: ${albaranesLabel}`,
      `Total factura: ${facturaTotalLabel}`,
      `Total albaranes: ${albaranesTotalLabel}`,
      ...(totalFallbackEmailLines.length ? ['', ...totalFallbackEmailLines] : []),
      '',
      '=== TOTALES POR ALBARÁN (CON ARCHIVOS ORIGEN) ===',
      ...totalsByAlbaranLines,
      '',
      '=== ALBARANES CORRECTOS (número y nombre) ===',
      'Albaranes correctos (número y nombre guardado):',
      ...congruentAlbaranSummary,
      ...(normalizedIaNotes.length ? ['', '=== NOTAS IA ===', ...normalizedIaNotes] : []),
      'Se han comparado correctamente y todo bien.'
    ].join('\n'),
    html: `
      <div style="font-family: Arial, sans-serif; color: #222; line-height: 1.5; max-width: 760px;">
        <h2 style="margin: 0 0 12px; color: #17693a;">✅ <strong>Factura validada correctamente</strong></h2>

        <div style="background:#f6fbf8; border:1px solid #dcefe3; border-radius:8px; padding:12px; margin-bottom:12px;">
          <p style="margin:0 0 6px;"><strong>Factura comparada:</strong> <strong>${escapeHtml(facturaRef)}</strong></p>
          <p style="margin:0 0 6px;"><strong>Nombre archivo factura:</strong> <strong>${escapeHtml(fileName || 'N/A')}</strong></p>
          <p style="margin:0 0 6px;"><strong>Albaranes comparados:</strong> <strong>${escapeHtml(albaranesLabel)}</strong></p>
          <p style="margin:0 0 6px;"><strong>Total factura:</strong> <strong>${escapeHtml(facturaTotalLabel)}</strong></p>
          <p style="margin:0;"><strong>Total albaranes:</strong> <strong>${escapeHtml(albaranesTotalLabel)}</strong></p>
        </div>

        ${totalFallbackEmailHtml}

        <h3 style="margin:14px 0 8px; font-size:15px;">✅ Albaranes correctos</h3>
        <ul style="margin-top:0;">${htmlCongruentSummary}</ul>

        <h3 style="margin:14px 0 8px; font-size:15px;">📊 Totales por albarán (con archivos origen)</h3>
        <ul style="margin-top:0;">${htmlTotalsByAlbaran}</ul>

        ${htmlIaNotes}

        <p style="margin-top:12px;"><em>Se han comparado correctamente y todo bien.</em></p>
      </div>
    `
  };
}

function aggregateArticles(lines, mode = 'factura') {
  const map = new Map();
  lines.forEach(item => {
    const key = normalizeArticleName(item.articulo);
    if (!key) return;
    const quantity = Number(
      mode === 'factura'
        ? (item.kg ?? item.unidades ?? item.bulto ?? 0)
        : (item.kg ?? item.bulto ?? 0)
    );
    const importe = Number(item.importe ?? 0);
    const current = map.get(key) || { quantity: 0, importe: 0 };
    current.quantity += Number.isFinite(quantity) ? quantity : 0;
    current.importe += Number.isFinite(importe) ? importe : 0;
    map.set(key, current);
  });
  return map;
}

function numbersClose(a, b, tolerance) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return Math.abs(a - b) <= tolerance;
}

function parseComparableNumber(value) {
  if (value === null || value === undefined) return null;

  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }

  let text = String(value).trim();
  if (!text || text.toLowerCase() === 'nan') return null;

  // quitar espacios y €
  text = text.replace(/[€\s]/g, '');

  const hasComma = text.includes(',');
  const hasDot = text.includes('.');

  if (hasComma && hasDot) {
    // Caso: 1.234,56 (ES)
    if (text.lastIndexOf(',') > text.lastIndexOf('.')) {
      text = text.replace(/\./g, '').replace(',', '.');
    } else {
      // Caso: 1,234.56 (EN)
      text = text.replace(/,/g, '');
    }
  } else if (hasComma) {
    // Caso: 225,58
    text = text.replace(',', '.');
  }
  // Caso: 225.58 → se deja igual

  const num = Number(text);
  return Number.isFinite(num) ? num : null;
}

function amountToCents(value) {
  const numeric = parseComparableNumber(value);
  if (!Number.isFinite(numeric)) return null;
  return Math.round(numeric * 100);
}

function formatAmountEuro(value) {
  if (value === null || value === undefined || value === '') return 'No disponible';
  const numeric = typeof value === 'number' ? value : parseComparableNumber(value);
  if (!Number.isFinite(numeric)) {
    const raw = String(value || '').trim();
    if (!raw) return 'No disponible';
    return raw.includes('€') ? raw : `${raw}€`;
  }
  return `${numeric.toFixed(2)}€`;
}

function extractTotalDetectedFromTotalTxtText(totalText = '') {
  const text = String(totalText || '').trim();
  if (!text) return null;

  // 1) Intentar JSON directo (objeto completo)
  try {
    const parsed = JSON.parse(text);
    const direct = parseComparableNumber(parsed?.total);
    if (direct !== null) return direct;
  } catch (e) {
    // continuar con otras estrategias
  }

  // 2) Intentar primera línea JSON válida
  const firstLine = text.split(/\r?\n/).map(line => line.trim()).find(Boolean);
  if (firstLine) {
    try {
      const parsedLine = JSON.parse(firstLine);
      const lineTotal = parseComparableNumber(parsedLine?.total);
      if (lineTotal !== null) return lineTotal;
    } catch (e) {
      // continuar con regex
    }
  }

  // 3) Fallback robusto: buscar patrón textual total: <valor>
  const match = text.match(/"?total"?\s*[:=]\s*"?([-+]?\d[\d.,\s€]*)"?/i);
  if (match && match[1]) {
    return parseComparableNumber(match[1]);
  }

  return null;
}

function extractTotalsDetectedFromTotalTxtText(totalText = '') {
  const text = String(totalText || '').trim();
  if (!text) {
    return { total: null, totalSinIva: null, totalFallbackUsed: false, totalFallbackWarning: null, totalSumado: null };
  }

  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    const firstLine = text.split(/\r?\n/).map(line => line.trim()).find(Boolean);
    if (firstLine) {
      try {
        parsed = JSON.parse(firstLine);
      } catch {
        parsed = null;
      }
    }
  }

  if (parsed && typeof parsed === 'object') {
    const fallbackInfo = getTotalFallbackInfoFromResumen(parsed, 'albarán');
    return {
      total: parseComparableNumber(parsed?.total),
      totalSinIva: parseComparableNumber(parsed?.total_sin_iva),
      totalFallbackUsed: fallbackInfo.used,
      totalFallbackWarning: fallbackInfo.warning,
      totalSumado: fallbackInfo.totalSumado
    };
  }

  return {
    total: extractTotalDetectedFromTotalTxtText(totalText),
    totalSinIva: null,
    totalFallbackUsed: false,
    totalFallbackWarning: null,
    totalSumado: null
  };
}

function addEuroSymbolToAmounts(text = '') {
  const input = String(text || '');
  return input
    .replace(/(factura=)([-+]?\d*\.?\d+)(?!€)/gi, '$1$2€')
    .replace(/(albar[aá]n=)([-+]?\d*\.?\d+)(?!€)/gi, '$1$2€')
    .replace(/(suma_albaranes=)([-+]?\d*\.?\d+)(?!€)/gi, '$1$2€');
}

function compareArticleMaps(facturaMap, albaranMap) {
  const issues = [];
  const qtyTolerance = 0.01;
  const importeTolerance = 0.5;

  facturaMap.forEach((fact, key) => {
    const alb = albaranMap.get(key);
    if (!alb) {
      issues.push(`Artículo en factura no encontrado en albarán: ${key}`);
      return;
    }
    if (!numbersClose(fact.quantity, alb.quantity, qtyTolerance)) {
      issues.push(`Cantidad distinta para ${key}: factura=${fact.quantity}, albarán=${alb.quantity}`);
    }
    if (!numbersClose(fact.importe, alb.importe, importeTolerance)) {
      issues.push(`Importe distinto para ${key}: factura=${fact.importe}, albarán=${alb.importe}`);
    }
  });

  albaranMap.forEach((alb, key) => {
    if (!facturaMap.has(key)) {
      issues.push(`Artículo en albarán no encontrado en factura: ${key}`);
    }
  });

  return issues;
}

function buildTxtFilesFromAnalysis(analysisText, sourceFileName = null) {
  const sections = extractAnalysisSections(analysisText);
  if (!sections) return null;

  const { articulosRaw, resumenRaw, isFactura } = sections;
  const resumenLine = resumenRaw.split(/\r?\n/).find(line => line.trim());
  let resumenObj = null;
  let firstArticuloObj = null;

  if (resumenLine) {
    try {
      resumenObj = JSON.parse(resumenLine);
    } catch (e) {
      resumenObj = null;
    }
  }

  const firstArticuloLine = articulosRaw.split(/\r?\n/).find(line => line.trim());
  if (firstArticuloLine) {
    try {
      firstArticuloObj = JSON.parse(firstArticuloLine);
    } catch (e) {
      firstArticuloObj = null;
    }
  }

  const docNum = isFactura
    ? (resumenObj?.num_factura || firstArticuloObj?.num_factura)
    : (resumenObj?.num_albaran || firstArticuloObj?.num_albaran);

  const safeNum = sanitizeFileName(docNum || 'SinNumero');
  const suffix = isFactura ? 'Fact' : 'Alb';
  const files = [];

  const enrichedArticulos = appendSourceToJsonLines(articulosRaw, sourceFileName);
  const enrichedResumen = resumenLine ? appendSourceToJsonObject(resumenLine, sourceFileName) : resumenLine;

  // SOLICITUD CLIENTE: NO crear TXT no-total (artículos por línea).
  // Se mantiene el bloque antiguo comentado para histórico.
  // if (enrichedArticulos) {
  //   files.push({
  //     name: `${safeNum}${suffix}.txt`,
  //     content: enrichedArticulos
  //   });
  // }

  if (enrichedResumen) {
    if (isFactura) {
      files.push({
        name: `Total${safeNum}${suffix}.txt`,
        content: enrichedResumen
      });
    } else {
      let resumenForTotals = null;
      try {
        resumenForTotals = JSON.parse(enrichedResumen);
      } catch (e) {
        resumenForTotals = null;
      }

      const resumenAlbaranes = Array.isArray(resumenForTotals?.albaranes)
        ? resumenForTotals.albaranes
        : [];

      if (resumenAlbaranes.length) {
        const createdNames = new Set();
        for (const albaran of resumenAlbaranes) {
          const rawNum = albaran?.num_albaran;
          const safeAlbNum = sanitizeFileName(rawNum || 'SinNumero');
          const fileName = `Total${safeAlbNum}Alb.txt`;
          if (createdNames.has(fileName.toLowerCase())) continue;
          createdNames.add(fileName.toLowerCase());

          const resumenPorAlbaran = {
            num_albaran: rawNum ?? null,
            fecha: albaran?.fecha ?? null,
            total_sin_iva: albaran?.total_sin_iva ?? null,
            porcentaje_iva: albaran?.porcentaje_iva ?? null,
            iva: albaran?.iva ?? null,
            total: albaran?.total ?? null,
            // Antes faltaban estos tres campos: el TXT que se sube a Drive desde
            // aquí se generaba sin ellos, así que aunque el backend calculara el
            // total por IVA/subtotal (fallback), ese aviso nunca llegaba al informe
            // de comparación (que los lee de este mismo TXT vía
            // extractTotalsDetectedFromTotalTxtText / getTotalFallbackInfoFromResumen).
            total_sumado: albaran?.total_sumado ?? null,
            total_calculado_por_suma: albaran?.total_calculado_por_suma === 'Sí' ? 'Sí' : 'No',
            total_fallback_warning: albaran?.total_fallback_warning ?? null,
            error: 'No',
            source_file: sourceFileName || null
          };

          files.push({
            name: fileName,
            content: JSON.stringify(resumenPorAlbaran)
          });
        }
      }

      if (!files.length) {
        files.push({
          name: `Total${safeNum}${suffix}.txt`,
          content: enrichedResumen
        });
      }
    }
  }

  return { files, isFactura };
}

function getAnalyzeEndpoint(docType) {
  const key = normalizeDocumentType(docType);
  const endpoint = ANALYZE_ENDPOINTS[key] || ANALYZE_ENDPOINTS.albaran;
  return `${BACKEND_URL}${endpoint}`;
}

async function analyzeFileWithBackendIA(filePath, mimeType = '', originalName = '', docType = 'albaran', postProcess = null, queueId = null, scope = null) {
  const sessionId = store.get('sessionId');
  if (!sessionId) {
    throw new Error('Sesión requerida para analizar documento');
  }

  mainLog('info', 'analyzeFileWithBackendIA:start', {
    filePath,
    mimeType,
    originalName,
    docType
  });

  // 1) Flujo principal: enviar el ARCHIVO real al backend para que lo procese con OpenAI.
  try {
    const saved = scope && queueId ? analysisProgress.get(scope, queueId) : null;
    if (saved?.analysisResult?.success) return saved.analysisResult.raw;
    if (saved?.jobId) {
      activeJobsByQueueId.set(queueId, { jobId: saved.jobId });
      if (saved.resumeJob) {
        // The retry itself can lose its reply. Poll first: never rewind a job
        // that already resumed, completed, or requires manual review.
        const {data:job}=await readJob(saved.jobId,uploadCredentials(scope, sessionId));
        if (job.status==='error' && jobAllowsResume(job)) await postReservedJSON(`/job/${saved.jobId}/retry`, {}, scope);
        analysisProgress.save(scope,queueId,{resumeJob:false});
      }
      return await pollJobResult(saved.jobId, { sessionId, queueId, scope });
    }
    const p = postProcess || {};
    const fields = {sessionId, postProcessTxtFolderId:p.txtFolderId,
      postProcessSourceDriveFileId:p.sourceDriveFileId, postProcessSourceDriveFromFolderId:p.sourceDriveFromFolderId,
      postProcessSourceDriveToFolderId:p.sourceDriveToFolderId, postProcessSourceFileName:p.sourceFileName,
      fileSha256:p.fileSha256, fileSize:p.fileSize, facturaTxtFolderId:p.facturaTxtFolderId,
      facturaSourceDriveToFolderId:p.facturaSourceDriveToFolderId, albaranTxtFolderId:p.albaranTxtFolderId,
      albaranSourceDriveToFolderId:p.albaranSourceDriveToFolderId};
    const fileEndpoint = getAnalyzeEndpoint(docType);
    const directResponse = p.reservedDrive
      ? await postReservedJSON('/analyze/document/auto/reserved', { ...fields, driveId:p.sourceDriveFileId, targetFolderId:p.sourceDriveFromFolderId, queueId }, scope)
      : await submitDocument({url:fileEndpoint,fields,filePath,mimeType,originalName,queueId,
        retryUncertain:true, ...uploadCredentials(scope, sessionId)});
    if (p.reservedDrive && !directResponse?.data?.job_id) throw Object.assign(new Error('No se confirmó el job; se conserva el ID de Drive'),{recoverable:true});

    // Flujo asíncrono (nuevo): el backend devuelve { job_id } inmediatamente
    if (directResponse?.data?.job_id) {
      mainLog('info', 'analyzeFileWithBackendIA:job-submitted', {
        endpoint: fileEndpoint,
        jobId: directResponse.data.job_id
      });
      // Registrar jobId para que cancel-queue-item pueda cancelarlo en el backend
      if (queueId) {
        activeJobsByQueueId.set(queueId, { jobId: directResponse.data.job_id });
        if (scope) analysisProgress.save(scope, queueId, { jobId: directResponse.data.job_id });
        if (pendingCancellations.has(queueId)) {
          await axios.post(`${BACKEND_URL}/job/${directResponse.data.job_id}/cancel`, { sessionId:store.get('sessionId') }, { timeout: 10000 });
        }
      }
      const jobResult = await pollJobResult(directResponse.data.job_id, { sessionId:store.get('sessionId'), queueId, scope });
      mainLog('info', 'analyzeFileWithBackendIA:job-done', {
        jobId: directResponse.data.job_id,
        hasAnalysis: Boolean(jobResult?.analysis)
      });
      return jobResult;
    }

    // Flujo síncrono (legado): el backend devuelve { success, analysis } directamente
    mainLog('info', 'analyzeFileWithBackendIA:file-endpoint-ok', {
      endpoint: fileEndpoint,
      hasAnalysis: Boolean(directResponse?.data?.analysis)
    });

    return directResponse.data;
  } catch (error) {
    mainLog('warn', 'analyzeFileWithBackendIA:file-endpoint-error', {
      docType,
      error: serializeError(error)
    });
    // SOLICITUD CLIENTE: no permitir fallback OCR. Solo pipeline IA.
    throw error;
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function getAuthStoreKeys(purpose = 'primary') {
  if (purpose === 'billing') {
    return {
      sessionIdKey: 'billingSessionId',
      refreshTokenKey: 'billingRefreshToken'
    };
  }

  return {
    sessionIdKey: 'sessionId',
    refreshTokenKey: 'refreshToken'
  };
}

function getStoredAuth(purpose = 'primary') {
  const keys = getAuthStoreKeys(purpose);
  return {
    sessionId: store.get(keys.sessionIdKey) || null,
    refreshToken: store.get(keys.refreshTokenKey) || null
  };
}

function setStoredAuth({ sessionId, refreshToken } = {}, purpose = 'primary') {
  const keys = getAuthStoreKeys(purpose);

  if (sessionId === null) {
    store.delete(keys.sessionIdKey);
  } else if (sessionId !== undefined) {
    store.set(keys.sessionIdKey, sessionId);
  }

  if (refreshToken === null) {
    store.delete(keys.refreshTokenKey);
  } else if (refreshToken !== undefined) {
    store.set(keys.refreshTokenKey, refreshToken);
  }

  log.info('[AuthStore] setStoredAuth', {
    purpose,
    hasSessionId: Boolean(store.get(keys.sessionIdKey)),
    hasRefreshToken: Boolean(store.get(keys.refreshTokenKey))
  });
}

const verifications=new Map();
async function refreshSessionTokens(purpose = 'primary', validate = null) {
  const { sessionId, refreshToken } = getStoredAuth(purpose);
  if (!sessionId) {
    return null;
  }

  log.info('[AuthStore] refreshSessionTokens:request', {
    purpose,
    hasSessionId: Boolean(sessionId),
    hasRefreshToken: Boolean(refreshToken)
  });

  let pending=verifications.get(purpose);
  if (!pending || pending.sessionId!==sessionId || pending.refreshToken!==refreshToken) {
    const promise=axios.post(`${BACKEND_URL}/auth/verify`,{sessionId,refreshToken},{timeout:DEFAULT_TIMEOUT_MS,maxRedirects:0});
    pending={sessionId,refreshToken,promise};verifications.set(purpose,pending);
  }
  let response;
  try { response=await pending.promise; }
  finally {if(verifications.get(purpose)===pending)verifications.delete(purpose);}

  const nextSessionId = response?.data?.sessionId;
  const current=getStoredAuth(purpose);
  if (current.sessionId!==sessionId && current.sessionId!==nextSessionId) throw Error('La sesión cambió durante la renovación');
  if (validate) validate(response.data);
  const nextRefreshToken = response?.data?.refreshToken;
  if (nextSessionId || nextRefreshToken) {
    setStoredAuth({
      sessionId: nextSessionId,
      refreshToken: nextRefreshToken
    }, purpose);

    log.info('[AuthStore] refreshSessionTokens:response', {
      purpose,
      hasNextSessionId: Boolean(nextSessionId),
      hasNextRefreshToken: Boolean(nextRefreshToken)
    });
  }

  return response?.data || null;
}

function isRetryableError(error) {
  const code = error?.code || '';
  const status = error?.response?.status;
  const responseData = error?.response?.data;
  const responseText = typeof responseData === 'string'
    ? responseData
    : JSON.stringify(responseData || {});
  const isRateLimit403 = status === 403 && /rate.?limit|quota|userRateLimitExceeded|rateLimitExceeded/i.test(responseText);

  return (
    code === 'ECONNRESET' ||
    code === 'ECONNABORTED' ||
    code === 'ETIMEDOUT' ||
    status === 408 ||
    status === 429 ||
    isRateLimit403 ||
    (status && status >= 500)
  );
}

function isRecoverableDocumentError(error) {
  if (typeof error?.recoverable === 'boolean') return error.recoverable;
  return Boolean(isRetryableError(error) || error?.response?.status === 401 ||
    (!error?.response && ['ENOTFOUND','ECONNREFUSED','EAI_AGAIN','ERR_NETWORK','EPIPE'].includes(error?.code)));
}

function jobAllowsResume(job) {
  // Older backends only returned the reason; never override an explicit false.
  return job.retryable ?? /^DOCUMENT_(AUTH_REQUIRED|SOURCE_PENDING):/.test(job.error);
}

async function postWithRetry(url, data, options = {}) {
  const retries = options.retries ?? 3;
  const delayMs = options.delayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS;
  const backoffFactor = options.backoffFactor ?? 2;
  const jitter = options.jitter ?? true;
  const timeout = options.timeout ?? DEFAULT_TIMEOUT_MS;
  const axiosOptions = options.axiosOptions || {};

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      mainLog('info', 'postWithRetry:attempt', {
        url,
        attempt: attempt + 1,
        totalAttempts: retries + 1,
        timeout
      });
      return await axios.post(url, data, { timeout, ...axiosOptions });
    } catch (error) {
      const status = Number(error?.response?.status || 0);
      const allowAuthRefresh = options.allowAuthRefresh !== false;
      const isAuthEndpoint = /\/auth\/(verify|logout)\b/.test(String(url || ''));
      const refreshedKey = '__authRefreshTried';

      if (
        status === 401
        && allowAuthRefresh
        && !isAuthEndpoint
        && !options[refreshedKey]
      ) {
        try {
          const next = await refreshSessionTokens('primary');
          if (!next?.sessionId || typeof data?.append === 'function') throw new Error('Reanudar con credenciales vigentes y un cuerpo nuevo');
          if (data?.sessionId) data = { ...data, sessionId: next.sessionId };
          options[refreshedKey] = true;
          continue;
        } catch (refreshError) {
          mainLog('warn', 'postWithRetry:auth-refresh-failed', {
            url,
            error: serializeError(refreshError)
          });
        }
      }

      if (attempt >= retries || !isRetryableError(error)) {
        mainLog('error', 'postWithRetry:final-error', {
          url,
          attempt: attempt + 1,
          error: serializeError(error)
        });
        throw error;
      }

      const expDelay = Math.min(delayMs * Math.pow(backoffFactor, attempt), maxDelayMs);
      const finalDelay = jitter
        ? Math.floor(expDelay * (0.75 + Math.random() * 0.5))
        : expDelay;
      mainLog('warn', 'postWithRetry:retrying', {
        url,
        nextAttempt: attempt + 2,
        delayMs: finalDelay,
        error: serializeError(error)
      });
      await sleep(finalDelay);
    }
  }
}

/**
 * Hace polling a GET /job/:id hasta que el job tenga status 'done' o 'error'.
 * Retorna el result del job si se completa con éxito, lanza error si falla o hay timeout.
 */
async function readJob(jobId,auth) {
  const request=token=>axios.get(`${BACKEND_URL}/job/${jobId}`,{timeout:DEFAULT_TIMEOUT_MS,maxRedirects:0,headers:{Authorization:`Bearer ${token}`}});
  const token=auth.getToken();
  try {return await request(token);} catch(e) {
    if(e.response?.status!==401) throw e;
    await auth.renew(token);return request(auth.getToken());
  }
}
async function pollJobResult(jobId, options = {}) {
  const intervalMs = options.intervalMs || JOB_POLL_INTERVAL_MS;
  const maxAttempts = options.maxAttempts || JOB_POLL_MAX_ATTEMPTS;
  const auth = uploadCredentials(options.scope,store.get('sessionId'));

  mainLog('info', 'pollJobResult:start', { jobId, intervalMs, maxAttempts });

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    await sleep(intervalMs);

    try {
      const response = await readJob(jobId,auth);

      const job = response.data;
      if (job.status === 'done' && !job.result?.analysis) throw Object.assign(new Error('El job no contiene un resultado válido'), {jobError:true});
      if (job.status === 'error' && jobAllowsResume(job) && options.scope && options.queueId) {
        analysisProgress.save(options.scope,options.queueId,{resumeJob:true,status:'Pendiente de reanudar',error:job.error});
        throw Object.assign(new Error(job.error),{jobError:true,recoverable:true});
      }
      const step = queueStepForJob(job.status);
      if (options.queueId && step) {
        if (options.scope) {
          const patch = { status: step, error: job.error || null };
          if (job.status === 'done') {
            patch.analysisResult = { success: true, analysis: job.result?.analysis || '', raw: job.result };
          }
          analysisProgress.save(options.scope, options.queueId, patch);
          if (job.status === 'done' && axios.post) {
            // Only acknowledge AFTER local persistence. A lost ack leaks retention, not the result.
            await axios.post(`${BACKEND_URL}/job/${jobId}/ack`, {sessionId:auth.getToken()}, {timeout:DEFAULT_TIMEOUT_MS}).catch(()=>{});
          }
        }
        emitToRenderer('queue-event', {
          type: job.status === 'error' ? 'error' : 'step',
          id: options.queueId, step, message: job.error, scope: options.scope
        });
      }

      if (job.status === 'done') {
        mainLog('info', 'pollJobResult:done', { jobId, attempt });
        return job.result;
      }

      if (job.status === 'cancelled') {
        mainLog('info', 'pollJobResult:cancelled', { jobId });
        const cancelErr = new Error(job.error || 'Cancelado por el usuario');
        cancelErr.cancelled = true;
        throw cancelErr;
      }

      if (job.status === 'error') {
        mainLog('error', 'pollJobResult:job-error', { jobId, error: job.error });
        const jobErr = new Error(job.error || `El job ${jobId} terminó con error`);
        jobErr.jobError = true;
        throw jobErr;
      }

      // status === 'pending' | 'processing' → seguir esperando
      mainLog('info', 'pollJobResult:waiting', { jobId, status: job.status, attempt });
    } catch (error) {
      // Errores del propio job (cancelado/fallido): propagar inmediatamente sin reintentar
      if (error.cancelled || error.jobError) throw error;
      // Error de red transitorio — reintentar
      if (!error.response && (error.request || ['ECONNRESET','ECONNREFUSED','ECONNABORTED','ETIMEDOUT','ERR_NETWORK','ENOTFOUND'].includes(error.code))) {
        mainLog('warn', 'pollJobResult:network-error', {
          jobId,
          attempt,
          message: error.message
        });
        continue;
      }
      throw error;
    }
  }

  throw Object.assign(new Error(`Timeout esperando resultado del job ${jobId} (${maxAttempts * intervalMs / 1000}s)`),{recoverable:true});
}

async function moveDriveFileWithBackoff(fileId, addParents = [], removeParents = []) {
  const sessionId = store.get('sessionId');
  if (!sessionId) {
    throw new Error('Sesión requerida para mover archivo');
  }
  if (!fileId) {
    throw new Error('fileId requerido para mover archivo');
  }

  const addList = Array.isArray(addParents) ? addParents.filter(Boolean) : (addParents ? [addParents] : []);
  const removeList = Array.isArray(removeParents) ? removeParents.filter(Boolean) : (removeParents ? [removeParents] : []);

  const response = await postWithRetry(`${BACKEND_URL}/drive/move`, {
    sessionId,
    fileId,
    addParents: addList,
    removeParents: removeList
  }, {
    retries: 5,
    delayMs: 700,
    maxDelayMs: 10000,
    backoffFactor: 2,
    jitter: true,
    timeout: 60000
  });

  mainLog('info', 'moveDriveFileWithBackoff:ok', {
    fileId,
    addParents: addList,
    removeParents: removeList
  });

  return response.data;
}

async function moveDriveFilesWithBackoff(moves = [], options = {}) {
  const list = Array.isArray(moves) ? moves.filter(Boolean) : [];
  const concurrency = Math.max(1, Number(options.concurrency) || 2);
  if (!list.length) return [];

  const results = new Array(list.length);
  let nextIndex = 0;

  async function worker() {
    while (true) {
      const current = nextIndex;
      nextIndex += 1;
      if (current >= list.length) break;
      const move = list[current] || {};
      results[current] = await moveDriveFileWithBackoff(move.fileId, move.addParents || [], move.removeParents || []);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, list.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

async function analyzeFilesWithBackendIABatch(items = [], docType = 'albaran', scope = null) {
  const validItems = (Array.isArray(items) ? items : []).filter(item => item?.filePath);
  if (!validItems.length) return [];

  mainLog('info', 'analyzeFilesWithBackendIABatch:start', {
    docType,
    totalItems: validItems.length
  });

  const results = [];
  for (const item of validItems) {
    const queueId = item.queueId || null;

    // Comprobar cancelación ANTES de enviar el archivo a la IA
    if (queueId && pendingCancellations.has(queueId)) {
      mainLog('info', 'analyzeFilesWithBackendIABatch:cancelled-before-submit', { queueId });
      if (scope) analysisProgress.save(scope, queueId, { status: 'Cancelado', error: 'Cancelado por el usuario' });
      pendingCancellations.delete(queueId);
      results.push({ success: false, cancelled: true, analysis: '', error: 'Cancelado por el usuario' });
      continue;
    }

    try {
      const single = await analyzeFileWithBackendIA(
        item.filePath,
        item.mimeType || '',
        item.originalName || '',
        docType,
        item.postProcess || null,
        queueId,
        scope
      );
      const result = { success: true, analysis: single?.analysis || '', raw: single };
      if (scope && queueId) analysisProgress.save(scope, queueId, { analysisResult: result });
      results.push(result);
    } catch (error) {
      const recoverable = !error.cancelled && (error.recoverable === true || (!error.jobError && item.postProcess?.reservedDrive === true && isRecoverableDocumentError(error)));
      const detail = error.response?.data?.error || error.message || String(error);
      const message = recoverable ? `Drive confirmado. ${detail}. Reanuda la misma selección.` : detail;
      if (scope && queueId) {
        analysisProgress.save(scope, queueId, {
          status: error.cancelled ? 'Cancelado' : recoverable ? 'Pendiente de reanudar' : 'Error',
          error: message
        });
      }
      if (error.cancelled) {
        results.push({ success: false, cancelled: true, analysis: '', error: 'Cancelado por el usuario' });
      } else {
        results.push({ success: false, analysis: '', error: message, recoverable });
      }
    } finally {
      if (queueId) {
        pendingCancellations.delete(queueId);
        activeJobsByQueueId.delete(queueId);
      }
    }
  }
  return results;
}

async function sendEmailNotification(subject, text, html = '') {
  const auth = getStoredAuth('primary');
  if (!auth?.sessionId) {
    throw new Error('Sesión requerida para enviar email');
  }

  const verifyResp = await refreshSessionTokens('primary');
  const recipientEmail = verifyResp?.email || null;
  const sessionId = store.get('sessionId');
  if (!recipientEmail) {
    throw new Error('No se pudo obtener el email del usuario en sesión para enviar notificación');
  }

  await postWithRetry(`${BACKEND_URL}/email/send`, {
    sessionId,
    to: recipientEmail,
    subject,
    text,
    html
  });
}

async function persistInvoiceComparisonStatus({ invoiceId = null, driveFileId = null, status, result = {} } = {}) {
  const sessionId = store.get('sessionId');
  if (!sessionId) throw new Error('Sesión requerida para actualizar el estado de la factura');
  if (!invoiceId && !driveFileId) return null;

  const response = await postWithRetry(`${BACKEND_URL}/documents/invoices/comparison-status`, {
    sessionId,
    invoiceId,
    driveFileId,
    status,
    result
  });
  return response?.data?.invoice || null;
}

async function uploadLocalFileToDrive(sessionId, filePath, targetFolderId) {
  const response = await submitDocument({url:`${BACKEND_URL}/drive/upload`,filePath,
    fields:{targetFolderId},timeout:DRIVE_UPLOAD_TIMEOUT_MS,...uploadCredentials(activeProgressScope,sessionId)});

  return response.data;
}

async function uploadGeneratedTxtFiles(targetFolderId, analysisText, sourceFileName = null) {
  const sessionId = store.get('sessionId');
  if (!sessionId || !targetFolderId) return;

  const payload = buildTxtFilesFromAnalysis(analysisText, sourceFileName);
  if (!payload || !payload.files.length) return;

  const tempDir = path.join(app.getPath('temp'), 'ia-json');
  fs.mkdirSync(tempDir, { recursive: true });

  for (const file of payload.files) {
    const safeName = sanitizeFileName(file.name);
    const tempPath = path.join(tempDir, safeName);
    fs.writeFileSync(tempPath, file.content || '', 'utf8');

    try {
      await uploadLocalFileToDrive(sessionId, tempPath, targetFolderId);
    } finally {
      try { fs.unlinkSync(tempPath); } catch (e) {}
    }
  }
}

async function waitForFileReady(filePath, attempts = 8, delayMs = 500) {
  for (let i = 0; i < attempts; i++) {
    try {
      const stat = fs.statSync(filePath);
      if (stat.size > 0) {
        return true;
      }
    } catch (e) {
      // ignore until file exists
    }
    await sleep(delayMs);
  }
  return false;
}

async function performLocalOCRWithRetry(filePath, mimeType, originalName) {
  let attempt = 0;
  while (attempt <= OCR_RETRY_ATTEMPTS) {
    try {
      return await performLocalOCR(filePath, mimeType, originalName);
    } catch (error) {
      if (attempt >= OCR_RETRY_ATTEMPTS) {
        throw error;
      }
      await sleep(OCR_RETRY_DELAY_MS);
      attempt += 1;
    }
  }
}

// Helper function to get binary paths
function getBinaryPaths() {
  // In production, binaries are in process.resourcesPath/bin
  // In development, they are in the assets folder
  const isPackaged = app.isPackaged;
  const basePath = isPackaged
    ? path.join(process.resourcesPath, 'bin')
    : path.join(__dirname, 'assets', 'bin', 'win');

  const buildPath = isPackaged
    ? path.join(process.resourcesPath, 'ocr')
    : path.join(__dirname, 'ocr');

  return {
    tesseract: path.join(basePath, 'tesseract', 'tesseract.exe'),
    tessdata: path.join(basePath, 'tesseract', 'tessdata'),
    pdftoppm: path.join(basePath, 'poppler', 'pdftoppm.exe'),
    ocr: path.join(buildPath,  'ocr.exe')
    // ocr: path.join(buildPath, 'ocr', 'ocr.exe')
  };
}

// Local OCR function using ocr.exe from build folder
async function performLocalOCR(filePath, mimeType, originalName) {
  return new Promise((resolve, reject) => {
    const binPaths = getBinaryPaths();
    const ocrExePath = binPaths.ocr;

    // Verify ocr.exe exists
    if (!fs.existsSync(ocrExePath)) {
      mainLog('error', 'performLocalOCR:missing-executable', {
        ocrExePath,
        filePath,
        mimeType,
        originalName
      });
      reject(new Error(`OCR executable not found at: ${ocrExePath}`));
      return;
    }

    mainLog('info', 'performLocalOCR:start', {
      filePath,
      mimeType,
      originalName,
      ocrExePath
    });

    const ocrProcess = spawn(ocrExePath, [filePath]);

    let stdout = '';
    let stderr = '';

    ocrProcess.stdout.on('data', (data) => {
      stdout += data.toString();
    });

    ocrProcess.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    ocrProcess.on('close', (code) => {
      if (code !== 0) {
        const message = stderr || 'OCR failed with no stderr output';
        mainLog('error', 'performLocalOCR:error', {
          filePath,
          code,
          stderr: message
        });
        reject(new Error(`OCR failed: ${message}`));
      } else {
        try {
          const result = JSON.parse(stdout);
          if (result.error) {
            mainLog('error', 'performLocalOCR:result-error', {
              filePath,
              resultError: result.error
            });
            reject(new Error(result.error));
          } else {
            mainLog('info', 'performLocalOCR:ok', {
              filePath,
              quality: result.quality,
              textLength: result?.text?.length || 0
            });
            resolve(result);
          }
        } catch (e) {
          mainLog('error', 'performLocalOCR:invalid-json-output', {
            filePath,
            stdoutPreview: (stdout || '').slice(0, 500),
            stderrPreview: (stderr || '').slice(0, 500)
          });
          reject(new Error('Invalid JSON output from OCR'));
        }
      }
    });
  });
}

const store = new Store({
  // Mantener siempre un almacenamiento estable para que la sesión sobreviva
  // entre reinicios de la app.
  name: 'config'
});
const analysisProgress = createAnalysisProgress(new Store({ name: 'analysis-progress' }));
let activeProgressScope = null;
const fileAuthority=createAuthority(new Store({name:'document-read-grants'}));
function assertScope(s) { if(!s || s!==activeProgressScope || !store.get('sessionId')) throw Error('Cuenta o cola no autorizada'); }
const queueAccess=require('./lib/queueAccess').createQueueAccess({progress:analysisProgress,authority:fileAuthority,assertScope,
  lookup:async (s,{driveId,queueId,fileSha256,targetFolderId})=>{
    try {return (await postReservedJSON('/drive/reserved/status',{driveId,queueId,fileSha256,targetFolderId},s)).data.file;}
    catch(e){throw Object.assign(Error(e.response?.data?.error || e.message),{recoverable:isRecoverableDocumentError(e)});}
  }});
async function queueViews(s) { const items=[]; for(const row of analysisProgress.list(s)) items.push(await queueAccess.view(s,row)); return items; }
let recovering=false;
ipcMain.handle('recover-pending',async (_,s,ids)=>{
  if(!Array.isArray(ids) || ids.length>20000 || !ids.every(validId)) throw Error('Selección inválida');
  assertScope(s); if(recovering) throw Error('Espere a que termine la selecci\u00f3n'); recovering=true;
  try { return await queueAccess.recover(s,async()=>{const r=await dialog.showOpenDialog(mainWindow,{title:'Recuperar archivos pendientes',properties:['openFile','multiSelections']});return r.canceled?[]:r.filePaths;},ids); }
  finally { recovering=false; }
});
function issueFiles(s,paths,folders) { assertScope(s); return fileAuthority.issue(s,paths,folders,()=>assertScope(s)); }
ipcMain.handle('accept-native-drop',(_,paths)=>{ if(!Array.isArray(paths)||paths.length>20000||!paths.every(p=>typeof p==='string' && path.isAbsolute(p))) throw Error('Selecci\u00f3n no autorizada'); return issueFiles(activeProgressScope,paths,true); });

function uploadCredentials(scope, initial) {
  let pinned = initial;
  const getToken = () => {
    if (scope) assertScope(scope);
    const current = store.get('sessionId');
    if (!current || (!scope && current !== pinned)) throw Error('La cuenta cambió durante la subida');
    return current;
  };
  return { getToken, renew: async rejected => {
    if (getToken() !== rejected) return; // same scoped account already refreshed
    const next = await refreshSessionTokens('primary', info => {
      if (!info?.sessionId || (scope && (activeProgressScope!==scope || progressScope(BACKEND_URL,info.organizationId,info.email)!==scope)))
        throw Error('Reautentica la misma cuenta para reanudar');
    });
    pinned = next.sessionId;
  }};
}

async function postReservedJSON(route, body, scope) {
  const auth=uploadCredentials(scope,store.get('sessionId')), token=auth.getToken();
  const request=()=>{
    if (!scope || activeProgressScope!==scope) throw new Error('Reautentica la misma cuenta para reanudar');
    return axios.post(`${BACKEND_URL}${route}`, {...body,sessionId:store.get('sessionId')}, {timeout:DEFAULT_TIMEOUT_MS});
  };
  try { return await request(); } catch(e) {
    if(e.response?.status!==401) throw e;
    await auth.renew(token);
    return request();
  }
}

ipcMain.handle('analysis-progress-load', async () => {
  fileAuthority.clear();
  activeProgressScope = null;
  try {
    const info = await refreshSessionTokens('primary');
    if (!info) return null;
    activeProgressScope = progressScope(BACKEND_URL, info.organizationId, info.email);
    return {
      email: info.email,
      scope: activeProgressScope,
      items: await queueViews(activeProgressScope)
    };
  } catch (error) {
    if (error?.response?.status !== 401) throw error;
    setStoredAuth({ sessionId: null, refreshToken: null });
    return null;
  }
});

ipcMain.handle('analysis-progress-save', async (event, scope, queueId, patch) => {
  if (!store.get('sessionId') || !scope || scope !== activeProgressScope) {
    throw new Error('La sesión de la cola ha cambiado');
  }
  return queueAccess.save(scope,queueId,patch);
});
ipcMain.handle('analysis-progress-item', async (event, scope, queueId) => {
  if (!scope || scope !== activeProgressScope || !store.get('sessionId')) throw new Error('Sesión de cola inválida');
  return queueAccess.view(scope,analysisProgress.get(scope,queueId));
});
let mainWindow;
let billingMonitorInterval = null;
let billingMonitorRunning = false;
let windowReadyResolve;
const windowReadyPromise = new Promise((resolve) => {
  windowReadyResolve = resolve;
});
const startupScanState = {
  inProgress: false,
  completed: false,
  waitingForSession: false
};

function resetSessionOnAppStart() {
  if (RESET_SESSION_ON_START) {
    store.delete('sessionId');
    store.delete('billingSessionId');
    store.delete('refreshToken');
    store.delete('billingRefreshToken');
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 900,
    height: 700,
    webPreferences: security.preferences(),
    icon: path.join(__dirname, 'assets/icon.png')
  });

  security.protect(mainWindow);
  mainWindow.webContents.session.setPermissionRequestHandler((_,__,callback)=>callback(false));
  mainWindow.webContents.session.setPermissionCheckHandler(()=>false);
  mainWindow.loadFile(path.join(__dirname,'user.html'));

  mainWindow.webContents.once('did-finish-load', () => {
    if (windowReadyResolve) {
      windowReadyResolve();
    }
  });
}

app.whenReady().then(() => {
  mainLog('info', 'app.whenReady:start');
  // La sesión persiste entre reinicios salvo que RESET_SESSION_ON_START=true.
  resetSessionOnAppStart();
  createWindow();

  if (ENABLE_STARTUP_NO_PROCESADO_SCAN) {
    scanNoProcesado('startup').catch((error) => {
      mainLog('error', 'scanNoProcesado:startup-error', serializeError(error));
    });
  }

  updateUpdaterState({
    status: 'checking',
    message: 'Buscando actualizaciones...'
  });

  // Verificar actualizaciones disponibles
  autoUpdater.checkForUpdatesAndNotify().catch((error) => {
    log.error('checkForUpdatesAndNotify error');
    updateUpdaterState({
      status: 'error',
      message: `No se pudo comprobar actualizaciones: ${error?.message || error}`
    });
  });

  // Event listeners para actualizaciones
  autoUpdater.on('checking-for-update', () => {
    log.info('Checking for update...');
    updateUpdaterState({
      status: 'checking',
      message: 'Buscando actualizaciones...'
    });
  });

  autoUpdater.on('update-available', (info) => {
    log.info('Update available');
    updateUpdaterState({
      status: 'available',
      message: `Nueva versión disponible (${info?.version || 'desconocida'}). Descargando...`,
      availableVersion: info?.version || null,
      progress: 0
    });
  });

  autoUpdater.on('update-not-available', (info) => {
    log.info('Update not available');
    updateUpdaterState({
      status: 'up-to-date',
      message: 'Ya tienes la última versión disponible.',
      availableVersion: info?.version || null,
      progress: null
    });
  });

  autoUpdater.on('error', (err) => {
    log.error('Updater error');
    updateUpdaterState({
      status: 'error',
      message: 'No se pudo completar la actualización.',
      progress: null
    });
  });

  autoUpdater.on('download-progress', (p) => {
    log.info('Download progress');
    updateUpdaterState({
      status: 'downloading',
      message: `Descargando actualización... ${Math.round(p?.percent || 0)}%`,
      progress: Number.isFinite(Number(p?.percent)) ? Number(p.percent) : null
    });
  });

  autoUpdater.on('update-downloaded', (info) => {
    log.info('Update downloaded; will install now');
    updateUpdaterState({
      status: 'downloaded',
      message: `Actualización lista (${info?.version || updaterState.availableVersion || 'nueva versión'}). Reinicia para instalar.`,
      downloadedVersion: info?.version || updaterState.availableVersion || null,
      progress: 100
    });
  });

  // El escaneo de "No procesado" solo se lanza cuando lo habilita su flag de entorno.
  mainLog('info', 'app.whenReady:done');
});

app.on('window-all-closed', () => {
  mainLog('info', 'app event:window-all-closed', { platform: process.platform });
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  mainLog('info', 'app event:activate', { openWindows: BrowserWindow.getAllWindows().length });
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

// Iniciar proceso de login
ipcMain.handle('google-login', async (event, isUser = false, purpose = 'primary') => {
  try {
    // Obtener URL de autenticación del backend
    const response = await axios.get(`${BACKEND_URL}/auth/url`, {
      params: { isUser }
    });
    
    const { authUrl, sessionId } = response.data;
    
    // Abrir navegador externo para login
    await shell.openExternal(security.external(authUrl,true));
    
    // Esperar a que el usuario complete el login (polling)
    const userData = await waitForAuth(sessionId);
    const verifiedSessionId = userData.sessionId;
    const verifiedRefreshToken = userData?.refreshToken || null;
    setStoredAuth({
      sessionId: verifiedSessionId,
      refreshToken: verifiedRefreshToken
    }, purpose);

    if (purpose === 'billing') {
      store.set('billingMode', 'separate');
      store.set('billingSessionId', verifiedSessionId);
      store.set('billingEmail', userData?.email || null);
      // Solicitud cliente: monitor de email desactivado.
      // startBillingMonitor();
    } else {
      // Invalidate any live selection before replacing the primary identity.
      // Persistent checkpoints are reloaded after verifying the new scope.
      activeProgressScope=null;
      fileAuthority.clear();
      store.set('sessionId', verifiedSessionId);

      const mode = store.get('billingMode');
      if (mode === 'same') {
        store.set('billingSessionId', verifiedSessionId);
        if (verifiedRefreshToken) {
          store.set('billingRefreshToken', verifiedRefreshToken);
        } else {
          store.delete('billingRefreshToken');
        }
        store.set('billingEmail', userData?.email || null);
      }
      // Solicitud cliente: monitor de email desactivado.
      // startBillingMonitor();

      if (ENABLE_STARTUP_NO_PROCESADO_SCAN) {
        scanNoProcesado('login').catch((error) => {
          mainLog('error', 'scanNoProcesado:login-error', serializeError(error));
        });
      }
    }
    return {email:userData.email};
    
  } catch (error) {
    console.error('Error en login:');
    const isConnectionRefused = error?.code === 'ECONNREFUSED' || /ECONNREFUSED/i.test(String(error?.message || ''));
    if (isConnectionRefused) {
      throw new Error(`No se pudo conectar al backend (${BACKEND_URL}). Si quieres backend local, arráncalo y define BACKEND_URL=http://127.0.0.1:3000`);
    }
    throw new Error('Error al iniciar sesión con Google');
  }
});

// Función para esperar autenticación
async function waitForAuth(sessionId, maxAttempts = 60) {
  for (let i = 0; i < maxAttempts; i++) {
    await new Promise(resolve => setTimeout(resolve, 2000)); // Esperar 2 segundos

    try {
      const response = await axios.post(`${BACKEND_URL}/auth/verify`, {
        sessionId
      },{timeout:DEFAULT_TIMEOUT_MS,maxRedirects:0});

      if (response.data.email && response.data.sessionId) {
        return response.data;
      }
    } catch (error) {
      // Continuar esperando
    }
  }
  
  throw new Error('Timeout: No se completó la autenticación');
}

// Compartir carpeta con usuarios (acepta folderId opcional)
ipcMain.handle('share-folder', async (event, emails, folderId = null) => {
  const sessionId = store.get('sessionId');
  
  try {
    const response = await postWithRetry(`${BACKEND_URL}/drive/share-folder`, {
      sessionId,
      emails,
      folderId
    });
    
    return response.data;
  } catch (error) {
    console.error('Error compartiendo carpeta:');
    throw new Error(error.response?.data?.error || 'Error al compartir carpeta');
  }
});

ipcMain.handle('search-drive-files', async (event, query) => {
  const sessionId = store.get('sessionId');

  try {
    const response = await postWithRetry(`${BACKEND_URL}/drive/search-files`, {
      sessionId,
      query
    });

    return response.data;
  } catch (error) {
    console.error('Error buscando archivos en Drive:');
    throw new Error(error.response?.data?.error || 'Error al buscar archivos');
  }
});

// Subir archivo
ipcMain.handle('upload-file', async (event, filePath, targetFolderId = null, selection = null) => {
  if (selection) {
    const { scope, queueId } = selection;
    const auth = () => {
      if (!scope || scope !== activeProgressScope || !store.get('sessionId')) throw new Error('Reautentica la misma cuenta para reanudar');
      return store.get('sessionId');
    };
    auth();
    const saved = analysisProgress.get(scope, queueId);
    if (!saved || !validId(queueId) || fileAuthority.grant(scope,queueId,filePath).hash !== selection.fileSha256) throw new Error('Selección no guardada; no se inició la subida');
    const sendingKey = `${scope}:${queueId}`;
    if (sendingReservedFiles.has(sendingKey)) throw Error('La misma selección ya se está subiendo');
    const controller = new AbortController();
    if (pendingCancellations.has(queueId) || saved.status==='Cancelado') throw Error('Subida cancelada');
    sendingReservedFiles.set(sendingKey,controller);
    const json = async (route, ref = {}) => (await postReservedJSON(route, ref, scope)).data;
    try {
      return await require('./lib/recoverUpload').recoverUpload({ saved,
        meta: { filePath, fileName: saved.fileName, queueId, targetFolderId, mimeType: selection.mimeType, fileSize: selection.fileSize, fileSha256: selection.fileSha256 },
        reserve: async () => (await json('/drive/reserve')).driveId,
        lookup: async ({ driveId, fileSha256 }) => (await json('/drive/reserved/status', { driveId, fileSha256, queueId, targetFolderId })).file,
        send: async ({ driveId, fileSha256 }) => {
          return fileAuthority.snapshot(scope,queueId,filePath, async safePath => {
            return (await submitDocument({url:`${BACKEND_URL}/drive/reserved/upload`,filePath:safePath,
              fields:{driveId,fileSha256,targetFolderId}, queueId, originalName:saved.fileName,
              mimeType:selection.mimeType, timeout:DRIVE_UPLOAD_TIMEOUT_MS, signal:controller.signal, ...uploadCredentials(scope,auth())})).data.file;
          });
        },
        save: patch => analysisProgress.save(scope,queueId,patch)
      });
    } catch (e) {
      if (controller.signal.aborted) throw Error('Subida cancelada');
      const detail=e.response?.data?.error || e.code || e.message;
      if (!isRecoverableDocumentError(e)) throw new Error(detail);
      throw Object.assign(new Error(`Subida pendiente de confirmar (${detail}). Reanuda la misma selección, no la vuelvas a añadir.`),{recoverable:true});
    } finally { sendingReservedFiles.delete(sendingKey); }
  }
  throw Error('Se requiere un archivo autorizado de la cola');
});

ipcMain.handle('select-file', async () => {
  const s=activeProgressScope; assertScope(s);
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Archivos admitidos', extensions: ['pdf', 'jpg', 'jpeg', 'png', 'bmp', 'tif', 'tiff', 'txt'] }
    ]
  });

  if (!result.canceled && result.filePaths.length > 0) {
    return issueFiles(s,result.filePaths,false);
  }
  return null;
});

// Seleccionar carpeta (modo explícito)
ipcMain.handle('select-folder', async () => {
  const s=activeProgressScope; assertScope(s);
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory']
  });

  if (!result.canceled && result.filePaths.length > 0) {
    return issueFiles(s,result.filePaths,true);
  }
  return null;
});

// Listar carpetas disponibles en Drive para la sesión
ipcMain.handle('list-folders', async () => {
  const sessionId = store.get('sessionId');
  try {
    const response = await postWithRetry(`${BACKEND_URL}/drive/list-folders`, { sessionId });
    return response.data.folders || [];
  } catch (error) {
    console.error('Error listando carpetas:');
    return [];
  }
});

// Listar contenido de una carpeta (carpetas y archivos)
ipcMain.handle('list-contents', async (event, folderId = null) => {
  const sessionId = store.get('sessionId');
  try {
    const response = await postWithRetry(`${BACKEND_URL}/drive/list-contents`, { sessionId, folderId });
    return response.data;
  } catch (error) {
    console.error('Error listando contenido:');
    throw error;
  }
});

// Abrir URL externa
ipcMain.handle('open-external', async (event, url) => {
  try {
    await shell.openExternal(security.external(url));
    return true;
  } catch (e) {
    console.error('Error abriendo URL externa:');
    return false;
  }
});

ipcMain.handle('open-user-manual', async () => {
  const manualPath = app.isPackaged
    ? path.join(process.resourcesPath, 'manuals', 'Manual de usuario DriveShare.pdf')
    : path.join(__dirname, 'assets', 'manuals', 'Manual de usuario DriveShare.pdf');

  const result = await shell.openPath(manualPath);
  if (result) {
    throw new Error(result);
  }
  return { success: true };
});

ipcMain.handle('get-database-view', async (event, tableName = null, limit = 100) => {
  const sessionId = store.get('sessionId');
  if (!sessionId) {
    throw new Error('Sesión requerida para ver la base de datos');
  }

  try {
    const response = await postWithRetry(`${BACKEND_URL}/database/view`, {
      sessionId,
      tableName,
      limit
    }, { timeout: 30000, retries: 1 });
    return response.data;
  } catch (error) {
    mainLog('error', 'get-database-view:error', serializeError(error));
    throw new Error(error.response?.data?.error || 'No se pudo cargar la base de datos');
  }
});

async function callFoodOrderBackend(pathname, payload = {}, fallbackMessage, options = {}) {
  const sessionId = store.get('sessionId');
  if (!sessionId) throw new Error('Sesión requerida para gestionar pedidos');
  try {
    const response = await postWithRetry(`${BACKEND_URL}${pathname}`, {
      ...payload,
      sessionId
    }, { timeout: 30000, retries: options.retries ?? 1 });
    return response.data;
  } catch (error) {
    throw new Error(error.response?.data?.error || error.message || fallbackMessage);
  }
}

ipcMain.handle('food-categories-list', async () => (
  callFoodOrderBackend('/food/categories/list', {}, 'No se pudieron cargar las categorías')
));

ipcMain.handle('food-category-create', async (event, payload = {}) => (
  callFoodOrderBackend('/food/categories/create', { name: payload.name }, 'No se pudo crear la categoría')
));

ipcMain.handle('food-suppliers-list', async () => (
  callFoodOrderBackend('/food/suppliers/list', {}, 'No se pudieron cargar los proveedores')
));

ipcMain.handle('food-supplier-create', async (event, payload = {}) => (
  callFoodOrderBackend('/food/suppliers/create', payload, 'No se pudo crear el proveedor')
));

ipcMain.handle('food-products-list', async (event, payload = {}) => (
  callFoodOrderBackend('/food/products/list', {
    search: payload.search || '',
    categoryIds: Array.isArray(payload.categoryIds) ? payload.categoryIds : [],
    includeInactive: payload.includeInactive === true
  }, 'No se pudieron cargar los productos')
));

ipcMain.handle('food-product-create', async (event, payload = {}) => (
  callFoodOrderBackend('/food/products/create', payload, 'No se pudo crear el producto')
));

ipcMain.handle('food-order-create', async (event, payload = {}) => (
  callFoodOrderBackend('/food/orders/create', {
    items: Array.isArray(payload.items) ? payload.items : [],
    notes: payload.notes || ''
  }, 'No se pudo preparar el pedido')
));

ipcMain.handle('food-order-status', async (event, payload = {}) => (
  callFoodOrderBackend('/food/orders/status', { orderId: payload.orderId }, 'No se pudo cargar el pedido')
));

ipcMain.handle('food-order-email-update', async (event, payload = {}) => (
  callFoodOrderBackend('/food/orders/email/update', payload, 'No se pudo actualizar el borrador')
));

ipcMain.handle('food-order-email-send', async (event, payload = {}) => (
  callFoodOrderBackend('/food/orders/email/send', { emailId: payload.emailId }, 'No se pudo enviar el email', { retries: 0 })
));

ipcMain.handle('compare-invoice-database', async (event, payload = {}) => {
  const sessionId = store.get('sessionId');
  if (!sessionId) throw new Error('Sesión requerida para comparar por base de datos');

  try {
    const response = await postWithRetry(`${BACKEND_URL}/documents/invoices/compare-database`, {
      sessionId,
      invoiceId: payload.invoiceId || null,
      driveFileId: payload.driveFileId || null
    }, { timeout: 60000, retries: 1 });
    return response.data;
  } catch (error) {
    throw Object.assign(new Error(error.response?.data?.error || error.message || 'No se pudo comparar la factura por base de datos'),{recoverable:isRecoverableDocumentError(error)});
  }
});

ipcMain.handle('compare-selected-invoices-database', async (event, payload = {}) => {
  const sessionId = store.get('sessionId');
  if (!sessionId) throw new Error('Sesión requerida para comparar facturas seleccionadas por base de datos');

  try {
    const response = await postWithRetry(`${BACKEND_URL}/documents/invoices/compare-selected-database`, {
      sessionId,
      invoiceIds: Array.isArray(payload.invoiceIds) ? payload.invoiceIds : []
    }, { timeout: 60000, retries: 1 });
    return response.data;
  } catch (error) {
    throw Object.assign(new Error(error.response?.data?.error || error.message || 'No se pudieron comparar las facturas seleccionadas por base de datos'),{recoverable:isRecoverableDocumentError(error)});
  }
});

ipcMain.handle('compare-pending-invoices-database', async (event, payload = {}) => {
  const sessionId = store.get('sessionId');
  if (!sessionId) throw new Error('Sesión requerida para comparar pendientes por base de datos');

  try {
    const response = await postWithRetry(`${BACKEND_URL}/documents/invoices/compare-pending-database`, {
      sessionId,
      limit: payload.limit || 200
    }, { timeout: 120000, retries: 1 });
    return response.data;
  } catch (error) {
    throw new Error(error.response?.data?.error || error.message || 'No se pudieron comparar las facturas pendientes por base de datos');
  }
});

// Only fixed messages appear on the desktop; never expose document names there.
let attentionNotification = null;
ipcMain.handle('queue-attention', (_, scope, reason) => {
  assertScope(scope);
  const previous = attentionNotification;
  attentionNotification = null;
  previous?.close();
  if (reason === 'clear' || !Notification.isSupported()) return;
  const body = {
    duplicate: 'Confirma si quieres volver a procesar un documento duplicado.',
    recover: 'Selecciona los archivos que faltan para continuar.',
    resume: 'Hay documentos pendientes de reanudar.'
  }[reason];
  const notice = new Notification({title: '⚠ Acción necesaria', body});
  attentionNotification = notice;
  notice.on('click', () => {
    if (attentionNotification !== notice || activeProgressScope !== scope || !mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    emitToRenderer('queue-attention-open', {scope});
  });
  notice.show();
});

ipcMain.handle('notify-tasks-completed', async () => {
  const title = 'Tareas completadas';
  const body = 'Se han procesado todos los archivos de la cola.';

  try {
    if (Notification.isSupported()) {
      const notification = new Notification({ title, body });
      notification.show();
      return { success: true, mode: 'notification' };
    }

    await dialog.showMessageBox(mainWindow, {
      type: 'info',
      buttons: ['OK'],
      title,
      message: title,
      detail: body
    });

    return { success: true, mode: 'dialog' };
  } catch (error) {
    mainLog('error', 'notify-tasks-completed:error', serializeError(error));
    return { success: false, error: error?.message || 'No se pudo mostrar la notificación' };
  }
});

// Crear carpeta en Drive
ipcMain.handle('create-folder', async (event, name, parentId = null) => {
  const sessionId = store.get('sessionId');
  try {
    const response = await postWithRetry(`${BACKEND_URL}/drive/create-folder`, { sessionId, name, parentId });
    return response.data;
  } catch (error) {
    console.error('Error creando carpeta:');
    throw Object.assign(new Error(error.response?.data?.error || 'Error al crear carpeta'),{recoverable:isRecoverableDocumentError(error)});
  }
});

// Elegir carpeta para un archivo usando diálogos nativos (evita prompt())
ipcMain.handle('choose-folder', async (event, fileName) => {
  const sessionId = store.get('sessionId');
  try {
    const resp = await postWithRetry(`${BACKEND_URL}/drive/list-folders`, { sessionId });
    const folders = resp.data.folders || [];

    const buttons = folders.map(f => f.name).slice(0, 20); // limit buttons for UI
    buttons.push('Crear nueva');
    buttons.push('Cancelar');

    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'question',
      buttons,
      defaultId: 0,
      cancelId: buttons.length - 1,
      message: `Selecciona carpeta para ${fileName}`
    });

    if (response === buttons.length - 1) {
      return null; // cancel
    }

    if (response === buttons.length - 2) {
      // Crear nueva carpeta: pedir nombre en una ventana modal (no crear en disco)
      const newName = await promptForFolderName(`DriveShare - ${new Date().toLocaleString()}`);
      if (!newName) return null;
      const created = await postWithRetry(`${BACKEND_URL}/drive/create-folder`, { sessionId, name: newName });
      return created.data.folderId;
    }

    // Selección de carpeta existente
    return folders[response].id;
  } catch (error) {
    console.error('Error en choose-folder:');
    return null;
  }
});

// Modal simple para pedir nombre de carpeta (devuelve string o null)
function promptForFolderName() {
  return new Promise((resolve,reject) => {
    const modal=new BrowserWindow({parent:mainWindow,modal:true,width:420,height:155,webPreferences:security.preferences('folderPreload.js')});
    security.protect(modal); modal.removeMenu();
    let answer=null;
    const listener=(event,name)=>{
      if(!security.trusted(event,modal,'folderPrompt.html')) return;
      if(name!==null && (typeof name!=='string' || name.length>255)) return;
      answer=name; modal.close();
    };
    ipcMain.on('folder-prompt-answer',listener);
    modal.once('closed',()=>{ipcMain.removeListener('folder-prompt-answer',listener);resolve(answer);});
    modal.loadFile(path.join(__dirname,'folderPrompt.html')).catch(e=>{reject(e);modal.close();});
  });
}

ipcMain.handle('get-user-info', async () => {
  const auth = getStoredAuth('primary');
  if (!auth?.sessionId) return null;

  const requestSessionInfo = async (sessionId) => {
    const response = await postWithRetry(`${BACKEND_URL}/session/info`, { sessionId }, {
      retries: 1,
      allowAuthRefresh: false
    });
    return {email: response?.data?.email || null};
  };

  try {
    return await requestSessionInfo(auth.sessionId);
  } catch (error) {
    const status = Number(error?.response?.status || 0);
    if (status === 401 && auth.refreshToken) {
      try {
        await refreshSessionTokens('primary');
        const refreshedSessionId = store.get('sessionId');
        if (refreshedSessionId) {
          return await requestSessionInfo(refreshedSessionId);
        }
      } catch (refreshError) {
        mainLog('warn', 'get-user-info:refresh-failed', {
          error: serializeError(refreshError)
        });
      }
    }

    store.delete('sessionId');
    store.delete('refreshToken');
    return null;
  }
});

ipcMain.handle('get-app-version', () => {
  return app.getVersion();
});

ipcMain.handle('updater-get-status', () => {
  return { ...updaterState };
});

ipcMain.handle('updater-check-now', async () => {
  updateUpdaterState({
    status: 'checking',
    message: 'Buscando actualizaciones...'
  });
  try {
    await autoUpdater.checkForUpdatesAndNotify();
    return { ok: true };
  } catch (error) {
    updateUpdaterState({
      status: 'error',
      message: `No se pudo comprobar actualizaciones: ${error?.message || error}`
    });
    throw error;
  }
});

ipcMain.handle('updater-install-now', async () => {
  if (updaterState.status !== 'downloaded') {
    throw new Error('La actualización todavía no está lista para instalarse.');
  }
  setTimeout(() => {
    try {
      autoUpdater.quitAndInstall();
    } catch (error) {
      log.error('quitAndInstall error');
    }
  }, 300);
  return { ok: true };
});

ipcMain.handle('get-billing-config', async () => {
  const mode = store.get('billingMode') || null;
  const email = store.get('billingEmail') || null;
  const primarySessionId = store.get('sessionId');

  if (!primarySessionId) {
    return { configured: false, mode: null, email: null };
  }

  if (!mode || !email) {
    return { configured: false, mode: null, email: null };
  }

  return { configured: true, mode, email };
});

ipcMain.handle('set-billing-email-same', async () => {
  const primarySessionId = store.get('sessionId');
  const primaryRefreshToken = store.get('refreshToken') || null;
  if (!primarySessionId) {
    throw new Error('No hay sesión principal activa');
  }

  const info = await refreshSessionTokens('primary');
  const email = info?.email || null;

  store.set('billingMode', 'same');
  store.set('billingSessionId', info?.sessionId || primarySessionId);
  if (info?.refreshToken || primaryRefreshToken) {
    store.set('billingRefreshToken', info?.refreshToken || primaryRefreshToken);
  } else {
    store.delete('billingRefreshToken');
  }
  store.set('billingEmail', email);
  // Solicitud cliente: desactivar procesos automáticos fuera del flujo manual de subida.
  // startBillingMonitor();

  return { configured: true, mode: 'same', email };
});

ipcMain.handle('start-billing-monitor', async () => {
  // Solicitud cliente: monitor de email desactivado.
  // startBillingMonitor();
  return { started: false, disabled: true };
});

ipcMain.handle('scan-no-procesado', async () => {
  if (!ENABLE_STARTUP_NO_PROCESADO_SCAN) {
    return { success: true, disabled: true };
  }

  await scanNoProcesado('manual');
  return { success: true, disabled: false };
});

ipcMain.handle('force-pending-comparison', async () => {
  const result = await forcePendingFacturasComparison('manual');
  return { success: true, disabled: false, ...result };
});

ipcMain.handle('set-invoice-comparison-status', async (event, payload = {}) => {
  return persistInvoiceComparisonStatus(payload);
});

ipcMain.handle('ensure-standard-folders', async () => {
  const sessionId = store.get('sessionId');
  if (!sessionId) {
    throw new Error('Sesión requerida para crear carpetas');
  }
  return ensureStandardFolders();
});

// Función para encontrar o crear la carpeta "Albaranes/No procesado"
async function getOrCreateAlbaranesNoProcesadoFolder(sessionId) {
  try {
    // Listar carpetas en la raíz
    const rootFoldersResp = await postWithRetry(`${BACKEND_URL}/drive/list-contents`, { sessionId, folderId: 'root' });
    const rootFolders = rootFoldersResp.data.files.filter(f => f.mimeType === 'application/vnd.google-apps.folder');

    let albaranesFolder = rootFolders.find(f => f.name === 'Albaranes');

    if (!albaranesFolder) {
      // Crear "Albaranes"
    const createResp = await postWithRetry(`${BACKEND_URL}/drive/create-folder`, { sessionId, name: 'Albaranes' });
      albaranesFolder = { id: createResp.data.folderId };
    }

    // Listar contenido de "Albaranes"
    const albaranesContentsResp = await postWithRetry(`${BACKEND_URL}/drive/list-contents`, { sessionId, folderId: albaranesFolder.id });
    const albaranesContents = albaranesContentsResp.data.files.filter(f => f.mimeType === 'application/vnd.google-apps.folder');

    let noProcesadoFolder = albaranesContents.find(f => f.name === 'No procesado');

    if (!noProcesadoFolder) {
      // Crear "No procesado" dentro de "Albaranes"
      const createResp = await postWithRetry(`${BACKEND_URL}/drive/create-folder`, { sessionId, name: 'No procesado', parentId: albaranesFolder.id });
      noProcesadoFolder = { id: createResp.data.folderId };
    }

    return noProcesadoFolder.id;
  } catch (error) {
    console.error('Error finding or creating Albaranes/No procesado folder:');
    throw new Error('Error al encontrar o crear carpeta Albaranes/No procesado');
  }
}

// Señal de cancelación desde el renderer: NO usa ipcMain.handle para no bloquear el renderer
ipcMain.on('cancel-queue-item', async (event, queueId) => {
  if (!security.trusted(event,mainWindow) || !validId(queueId) || (!activeJobsByQueueId.has(queueId) && !(activeProgressScope && analysisProgress.get(activeProgressScope,queueId)))) return;
  pendingCancellations.add(queueId);
  sendingReservedFiles.get(`${activeProgressScope}:${queueId}`)?.abort();
  mainLog('info', 'cancel-queue-item:received', { queueId });

  const info = activeJobsByQueueId.get(queueId);
  if (info?.jobId) {
    try {
      const sessionId = store.get('sessionId');
      if (sessionId) {
        await axios.post(`${BACKEND_URL}/job/${info.jobId}/cancel`, { sessionId }, { timeout: 10000 });
        mainLog('info', 'cancel-queue-item:backend-cancelled', { queueId, jobId: info.jobId });
      }
    } catch (err) {
      mainLog('error', 'cancel-queue-item:backend-cancel-error', {
        queueId,
        jobId: info.jobId,
        error: err?.message || String(err)
      });
    }
    activeJobsByQueueId.delete(queueId);
  }
});

// Punto de entrada IPC del flujo actual de análisis de archivos.
ipcMain.handle('calculate-file-hash', (_,ticket,originalName,mimeType,queueId) => {
  const s=activeProgressScope; assertScope(s); const g=fileAuthority.grant(s,queueId,ticket);
  return {fileSha256:g.hash,fileSize:g.size,originalName:path.basename(g.path),mimeType};
});

ipcMain.handle('check-duplicate-file', async (event, payload = {}) => {
  const sessionId = store.get('sessionId');
  if (!sessionId) {
    throw new Error('Sesión requerida para comprobar duplicados');
  }

  const fileSha256 = String(payload.fileSha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(fileSha256)) {
    throw new Error('Hash SHA-256 inválido');
  }

  const response = await postWithRetry(`${BACKEND_URL}/documents/check-duplicate`, {
    sessionId,
    fileSha256,
    fileSize: payload.fileSize ?? null,
    originalName: payload.originalName || null,
    mimeType: payload.mimeType || null
  }, {
    timeout: DEFAULT_TIMEOUT_MS,
    retries: 1
  });

  return response.data;
});

ipcMain.handle('analyze-files-batch', async (_,items,docType,scope) => {
  assertScope(scope);
  if(!Array.isArray(items)||!items.length||items.length>100) throw Error('Lote no admitido');
  const results=[];
  for(const item of items) {
    assertScope(scope);
    const row=validId(item.queueId) && analysisProgress.get(scope,item.queueId);
    if(!row) throw Error('Trabajo no autorizado');
    const prepared=row.preparedItem;
    const trustedItem={...item,filePath:'',postProcess:{...item.postProcess,reservedDrive:!!prepared?.reservedDrive,
      sourceDriveFileId:prepared?.uploadedFileId,sourceDriveFromFolderId:prepared?.targetFolderId,fileSha256:prepared?.fileSha256,fileSize:prepared?.fileSize}};
    const run=async filePath=>{assertScope(scope);return analyzeFilesWithBackendIABatch([{...trustedItem,filePath}],docType,scope);};
    if(row.analysisResult?.success || row.jobId || (prepared?.reservedDrive && prepared.uploadedFileId)) results.push(...await run('remote/document'));
    else if(prepared?.uploadedFileId) {
      const {localPath}=await downloadDriveFileToTemp({id:prepared.uploadedFileId},'documento');
      try {results.push(...await run(localPath));} finally {await fs.promises.unlink(localPath).catch(()=>{});}
    } else results.push(...await fileAuthority.snapshot(scope,item.queueId,item.filePath,run));
  }
  return results;
});

ipcMain.handle('ocr-document', async (event, filePath, mimeType, originalName) => {
  try {
    return await performLocalOCR(filePath, mimeType, originalName);
  } catch (error) {
    console.error('Error en OCR:');
    throw new Error(error.message || 'Error en OCR');
  }
});

// Enviar email (solo usado en comparaciones factura vs albarán)
ipcMain.handle('send-email', async (event, payload) => {
  const sessionId = store.get('sessionId');
  if (!sessionId) {
    throw new Error('Sesión requerida para enviar email');
  }

  const { to, subject, text, html } = payload || {};
  if (!to) {
    throw new Error('Destinatario requerido');
  }

  try {
    const response = await postWithRetry(`${BACKEND_URL}/email/send`, {
      sessionId,
      to,
      subject,
      text,
      html
    });
    return response.data;
  } catch (error) {
    console.error('Error enviando email:');
    const details = error.response?.data?.details;
    const baseMessage = error.response?.data?.error || 'Error al enviar email';
    const message = details ? `${baseMessage}: ${JSON.stringify(details)}` : baseMessage;
    throw new Error(message);
  }
});

ipcMain.handle('send-deduped-email', async (event, payload = {}) => {
  const sessionId = store.get('sessionId');
  if (!sessionId) throw new Error('Sesión requerida para enviar email');

  const { to, subject, notificationType } = payload;
  if (!to) throw new Error('Destinatario requerido');
  if (!subject) throw new Error('Asunto requerido');
  if (!notificationType) throw new Error('Tipo de notificación requerido');

  try {
    const response = await postWithRetry(`${BACKEND_URL}/email/send-deduped`, {
      ...payload,
      sessionId
    });
    return response.data;
  } catch (error) {
    console.error('Error enviando email deduplicado:');
    const details = error.response?.data?.details;
    const baseMessage = error.response?.data?.error || error.message || 'Error al enviar email';
    throw new Error(details ? `${baseMessage}: ${JSON.stringify(details)}` : baseMessage);
  }
});


// Eliminar archivo de Drive por ID (limpia archivos cuyo proceso fue cancelado antes de finalizar)
ipcMain.handle('delete-drive-file', async (event, scope, queueId) => {
  assertScope(scope);
  const row = analysisProgress.get(scope, queueId);
  // The cancel action only owns the Drive copy of this unfinished job.
  const fileId = row?.status === 'Cancelado' && !row.analysisResult?.success && row.preparedItem?.uploadedFileId;
  const sessionId = store.get('sessionId');
  if (!sessionId || !fileId) {
    return { success: false, error: 'sessionId o fileId requerido' };
  }
  try {
    const response = await postWithRetry(`${BACKEND_URL}/drive/delete-file`, { sessionId, fileId }, {
      timeout: DEFAULT_TIMEOUT_MS,
      retries: 0
    });
    mainLog('info', 'delete-drive-file:ok', { fileId });
    return response.data;
  } catch (error) {
    mainLog('error', 'delete-drive-file:error', { fileId, error: serializeError(error) });
    return { success: false, error: error?.message };
  }
});

// Mover archivo en Drive (agregar/quitar padres)
ipcMain.handle('move-file', async (event, fileId, addParents = [], removeParents = []) => {
  const sessionId = store.get('sessionId');
  if (!sessionId) {
    throw new Error('Sesión requerida para mover archivo');
  }
  if (!fileId) {
    throw new Error('fileId requerido para mover archivo');
  }

  const addList = Array.isArray(addParents) ? addParents : (addParents ? [addParents] : []);
  const removeList = Array.isArray(removeParents) ? removeParents : (removeParents ? [removeParents] : []);

  try {
    return await moveDriveFileWithBackoff(fileId, addList, removeList);
  } catch (error) {
    console.error('Error moviendo archivo:');
    throw Object.assign(new Error(error.response?.data?.error || 'Error al mover archivo'),{recoverable:isRecoverableDocumentError(error)});
  }
});

function isAllowedExtension(filePath) {
  const ext = path.extname(filePath || '').toLowerCase();
  return WATCHED_EXTENSIONS.includes(ext);
}


function emitToRenderer(channel, payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.webContents.send(channel, payload);
  } catch (e) {
    log.warn('No se pudo enviar evento');
  }
}

async function waitForWindowReady() {
  try {
    await windowReadyPromise;
  } catch (e) {
    // ignore
  }
}

async function processNoProcesadoFileWithEvents(fileMeta, queueId, options = {}) {
  const fileName = fileMeta.name || 'Archivo';
  const docType = normalizeDocumentType(fileMeta?.sourceRoot);
  const shouldEmitInit = options.emitQueueInit !== false;

  if (shouldEmitInit) {
    emitToRenderer('queue-event', {
      type: 'init',
      id: queueId,
      fileName,
      source: 'startup',
      docType
    });
  }

  let localPath = options.localPath || null;
  let mimeType = options.mimeType || '';

  if (!localPath) {
    const downloaded = await downloadDriveFileToTemp(fileMeta, fileName);
    localPath = downloaded.localPath;
    mimeType = downloaded.mimeType;
  }

  try {
    const ready = await waitForFileReady(localPath);
    if (!ready) {
      throw new Error('Archivo descargado no disponible para análisis');
    }

    let analysisResult = options.analysisResult || null;
    if (!analysisResult) {
      emitToRenderer('queue-event', { type: 'step', id: queueId, step: 'IA' });
      analysisResult = await analyzeFileWithBackendIA(localPath, mimeType, fileName, docType, {
        sourceDriveFileId: fileMeta?.id || null,
        sourceDriveFromFolderId: fileMeta?.noProcesadoId || null,
        sourceDriveToFolderId: options?.pipeline?.sourceToFolderId || null,
        sourceFileName: fileName
      });
    }

    if (docType === 'factura') {
      emitToRenderer('queue-event', { type: 'step', id: queueId, step: 'Finalizado' });
      return;
    }

    emitToRenderer('queue-event', { type: 'step', id: queueId, step: 'Enviando' });

    // Sin envío de email: se eliminó notificación por JSON

    emitToRenderer('queue-event', { type: 'step', id: queueId, step: 'Enviado' });
  } finally {
    try {
      if (localPath && fs.existsSync(localPath)) {
        fs.unlinkSync(localPath);
      }
    } catch (cleanupError) {
      log.warn('No se pudo limpiar archivo temporal descargado:');
    }
  }
}

async function downloadDriveFileToTemp(fileMeta, fallbackName) {
  const sessionId = store.get('sessionId');
  const attempts = 2;
  let lastError;

  for (let attempt = 0; attempt <= attempts; attempt += 1) {
    try {
      const downloadResponse = await postWithRetry(
        `${BACKEND_URL}/drive/download`,
        { sessionId, fileId: fileMeta.id },
        { timeout: 60000, axiosOptions: { responseType: 'stream' } }
      );

      const mimeType = decodeURIComponent(downloadResponse.headers['content-type'] || '');
      const localPath = await saveDownloadedFileToTemp(downloadResponse, fallbackName);
      const stats = fs.existsSync(localPath) ? fs.statSync(localPath) : null;
      if (!stats || stats.size === 0) {
        throw new Error('Descarga completada pero el archivo está vacío');
      }

      return { localPath, mimeType };
    } catch (error) {
      lastError = error;
      if (attempt >= attempts) break;
      await sleep(2000);
    }
  }

  throw lastError || new Error('No se pudo descargar archivo de Drive');
}

async function saveDownloadedFileToTemp(downloadResponse, fallbackName) {
  const tempDir = path.join(app.getPath('temp'), 'drive-downloads');
  fs.mkdirSync(tempDir, { recursive: true });
  const headerName = downloadResponse.headers['x-file-name'];
  const safeName = decodeURIComponent(headerName || fallbackName || 'documento').replace(/[\\/]/g, '_');
  const localPath = path.join(tempDir, `${crypto.randomUUID()}${/^\.\w{1,8}$/.test(path.extname(safeName)) ? path.extname(safeName) : '.bin'}`);

  if (downloadResponse.data && typeof downloadResponse.data.pipe === 'function') {
    await new Promise((resolve, reject) => {
      const writer = fs.createWriteStream(localPath);
      downloadResponse.data.pipe(writer);
      writer.on('finish', resolve);
      writer.on('error', reject);
    });
    return localPath;
  }

  if (Buffer.isBuffer(downloadResponse.data)) {
    fs.writeFileSync(localPath, downloadResponse.data);
    return localPath;
  }

  throw new Error('Descarga inválida desde Drive');
}

async function getDriveFolderByName(parentId, name) {
  const res = await postWithRetry(`${BACKEND_URL}/drive/list-contents`, {
    sessionId: store.get('sessionId'),
    folderId: parentId || null
  });

  const folders = (res.data?.files || []).filter(item => item.mimeType === 'application/vnd.google-apps.folder');
  return folders.find(folder => (folder.name || '').toLowerCase() === name.toLowerCase()) || null;
}

async function getOrCreateChildFolder(parentId, childName) {
  const existing = await getDriveFolderByName(parentId, childName);
  if (existing) {
    return existing;
  }

  const created = await postWithRetry(`${BACKEND_URL}/drive/create-folder`, {
    sessionId: store.get('sessionId'),
    name: childName,
    parentId
  });

  return { id: created.data.folderId, name: created.data.folderName || childName };
}

async function getDriveFileByExactName(parentId, fileName) {
  const res = await postWithRetry(`${BACKEND_URL}/drive/list-contents`, {
    sessionId: store.get('sessionId'),
    folderId: parentId || null
  });

  const files = (res.data?.files || []).filter(item => item.mimeType !== 'application/vnd.google-apps.folder');
  return files.find(file => (file.name || '').toLowerCase() === (fileName || '').toLowerCase()) || null;
}

async function ensureInformesTrackingFile() {
  const informesStructure = await ensureInformesFolders();
  const informesFolder = informesStructure?.rootFolder;

  let lastEmailFile = await getDriveFileByExactName(informesFolder.id, LAST_EMAIL_FILE_NAME);
  if (!lastEmailFile) {
    const upsertResp = await postWithRetry(`${BACKEND_URL}/drive/upsert-text-file`, {
      sessionId: store.get('sessionId'),
      folderId: informesFolder.id,
      fileName: LAST_EMAIL_FILE_NAME,
      content: ''
    }, { retries: 1, timeout: 60000 });
    lastEmailFile = upsertResp?.data?.file || await getDriveFileByExactName(informesFolder.id, LAST_EMAIL_FILE_NAME);
  }

  return {
    folder: informesFolder,
    file: lastEmailFile,
    structure: informesStructure
  };
}

async function ensureInformesFolders() {
  let informesFolder = await getDriveFolderByName(null, REPORTS_FOLDER_NAME);
  const created = [];
  if (!informesFolder) {
    const createdRoot = await postWithRetry(`${BACKEND_URL}/drive/create-folder`, {
      sessionId: store.get('sessionId'),
      name: REPORTS_FOLDER_NAME,
      parentId: null
    });
    informesFolder = { id: createdRoot.data.folderId, name: createdRoot.data.folderName || REPORTS_FOLDER_NAME };
    created.push(REPORTS_FOLDER_NAME);
  }

  const structures = {};
  for (const [sourceRoot, informesSubfolderName] of Object.entries(REPORTS_SUBFOLDERS)) {
    let sourceInformesFolder = await getDriveFolderByName(informesFolder.id, informesSubfolderName);
    if (!sourceInformesFolder) {
      sourceInformesFolder = await getOrCreateChildFolder(informesFolder.id, informesSubfolderName);
      created.push(`${REPORTS_FOLDER_NAME}/${informesSubfolderName}`);
    }

    let noProcesado = await getDriveFolderByName(sourceInformesFolder.id, 'No Procesado');
    if (!noProcesado) {
      noProcesado = await getOrCreateChildFolder(sourceInformesFolder.id, 'No Procesado');
      created.push(`${REPORTS_FOLDER_NAME}/${informesSubfolderName}/No Procesado`);
    }

    let noComparado = await getDriveFolderByName(sourceInformesFolder.id, 'No Comparado');
    if (!noComparado) {
      noComparado = await getOrCreateChildFolder(sourceInformesFolder.id, 'No Comparado');
      created.push(`${REPORTS_FOLDER_NAME}/${informesSubfolderName}/No Comparado`);
    }

    let documentosInformes = await getDriveFolderByName(sourceInformesFolder.id, 'Documentos-Informes');
    if (!documentosInformes) {
      documentosInformes = await getOrCreateChildFolder(sourceInformesFolder.id, 'Documentos-Informes');
      created.push(`${REPORTS_FOLDER_NAME}/${informesSubfolderName}/Documentos-Informes`);
    }

    structures[sourceRoot] = {
      informesFolder: sourceInformesFolder,
      noProcesado,
      noComparado,
      documentosInformes
    };
  }

  return {
    rootFolder: informesFolder,
    bySourceRoot: structures,
    created
  };
}

async function getInformesNoComparadoFolder(sourceRootName = 'Albaranes') {
  const normalized = normalizeDocumentType(sourceRootName) === 'factura' ? 'Facturas' : 'Albaranes';
  const structure = await ensureInformesFolders();
  const target = structure?.bySourceRoot?.[normalized]?.noComparado;
  if (!target?.id) {
    throw new Error(`No se pudo resolver Informes/${normalized} para No Comparado`);
  }
  return target;
}

async function getInformesNoProcesadoFolder(sourceRootName = 'Albaranes') {
  const normalized = normalizeDocumentType(sourceRootName) === 'factura' ? 'Facturas' : 'Albaranes';
  const structure = await ensureInformesFolders();
  const target = structure?.bySourceRoot?.[normalized]?.noProcesado;
  if (!target?.id) {
    throw new Error(`No se pudo resolver Informes/${normalized} para No Procesado`);
  }
  return target;
}

async function getInformesDocumentosFolder(sourceRootName = 'Albaranes') {
  const normalized = normalizeDocumentType(sourceRootName) === 'factura' ? 'Facturas' : 'Albaranes';
  const structure = await ensureInformesFolders();
  const target = structure?.bySourceRoot?.[normalized]?.documentosInformes;
  if (!target?.id) {
    throw new Error(`No se pudo resolver Informes/${normalized} para Documentos-Informes`);
  }
  return target;
}

async function readLastProcessedEmailState() {
  // Proceso de lectura de Ult_email.txt deshabilitado por solicitud.
  // No se elimina, se deja comentado.
  /*
  const tracking = await ensureInformesTrackingFile();
  const file = tracking?.file;

  if (!file?.id) {
    return { tracking, state: null };
  }

  try {
    const raw = await downloadDriveFileToString({ id: file.id, name: file.name || LAST_EMAIL_FILE_NAME });
    const trimmed = (raw || '').trim();
    if (!trimmed) {
      return { tracking, state: null };
    }

    try {
      const parsed = JSON.parse(trimmed);
      const historyId = parsed?.historyId ? String(parsed.historyId) : null;
      const messageId = parsed?.messageId ? String(parsed.messageId) : null;
      const internalDate = parsed?.internalDate ? Number(parsed.internalDate) : null;
      if (!historyId && !messageId && !internalDate) {
        return { tracking, state: null };
      }
      return {
        tracking,
        state: {
          historyId,
          messageId,
          internalDate: Number.isFinite(internalDate) ? internalDate : null,
          subject: parsed?.subject || null,
          from: parsed?.from || null,
          date: parsed?.date || null
        }
      };
    } catch {
      // Compatibilidad: si el fichero tenía solo el historyId/messageId en texto plano
      const asNumber = Number(trimmed);
      return {
        tracking,
        state: {
          historyId: Number.isFinite(asNumber) ? String(trimmed) : null,
          messageId: Number.isFinite(asNumber) ? null : trimmed,
          internalDate: null
        }
      };
    }
  } catch (error) {
    log.warn('No se pudo leer Ult_email.txt:');
    return { tracking, state: null };
  }
  */

  return { tracking: null, state: null };
}

async function writeLastProcessedEmailState(tracking, messageInfo = {}) {
  const folderId = tracking?.folder?.id;
  if (!folderId) return;

  const payload = {
    historyId: messageInfo?.historyId || null,
    messageId: messageInfo?.messageId || null,
    internalDate: messageInfo?.internalDate || null,
    subject: messageInfo?.subject || null,
    from: messageInfo?.from || null,
    date: messageInfo?.date || null,
    updatedAt: new Date().toISOString()
  };

  await postWithRetry(`${BACKEND_URL}/drive/upsert-text-file`, {
    sessionId: store.get('sessionId'),
    folderId,
    fileName: LAST_EMAIL_FILE_NAME,
    content: JSON.stringify(payload, null, 2)
  }, { retries: 1, timeout: 60000 });
}

function getPendingMessagesAfterLastState(messages = [], lastState = null) {
  if (!lastState || (!lastState.messageId && !lastState.internalDate)) {
    return messages;
  }

  const lastId = lastState?.messageId ? String(lastState.messageId) : null;
  const lastTs = Number(lastState?.internalDate || 0);
  const hasLastTs = Number.isFinite(lastTs) && lastTs > 0;

  if (hasLastTs) {
    return messages.filter((messageInfo) => {
      const currentId = messageInfo?.messageId ? String(messageInfo.messageId) : null;
      const currentTs = Number(messageInfo?.internalDate || 0);
      const hasCurrentTs = Number.isFinite(currentTs) && currentTs > 0;
      if (!hasCurrentTs) {
        return currentId ? currentId !== lastId : true;
      }
      if (currentTs > lastTs) return true;
      if (currentTs < lastTs) return false;
      return currentId ? currentId !== lastId : false;
    });
  }

  if (lastId) {
    const idx = messages.findIndex((messageInfo) => String(messageInfo?.messageId || '') === lastId);
    if (idx >= 0) {
      return messages.slice(idx + 1);
    }
    return messages;
  }

  return messages;
}

async function fetchLatestBillingHistoryId(sessionId) {
  const response = await postWithRetry(`${BACKEND_URL}/gmail/latest-history-id`, {
    sessionId
  }, { timeout: 60000, retries: 1 });

  return {
    historyId: response?.data?.historyId ? String(response.data.historyId) : null,
    messageId: response?.data?.messageId || null,
    internalDate: Number.isFinite(Number(response?.data?.internalDate))
      ? Number(response.data.internalDate)
      : null
  };
}

async function listBillingHistoryAttachments(sessionId, startHistoryId) {
  const response = await postWithRetry(`${BACKEND_URL}/gmail/history-attachments`, {
    sessionId,
    startHistoryId,
    maxResults: 500
  }, { timeout: 60000, retries: 1 });

  return {
    startHistoryId: response?.data?.startHistoryId ? String(response.data.startHistoryId) : null,
    newestHistoryId: response?.data?.newestHistoryId ? String(response.data.newestHistoryId) : null,
    attachments: Array.isArray(response?.data?.attachments) ? response.data.attachments : [],
    messages: Array.isArray(response?.data?.messages) ? response.data.messages : []
  };
}

async function getOrCreateNoComparadoFolder(rootFolderName) {
  const rootFolder = await getDriveFolderByName(null, rootFolderName);
  if (!rootFolder) {
    throw new Error(`No se encontró la carpeta "${rootFolderName}" en Drive`);
  }

  return getOrCreateChildFolder(rootFolder.id, 'No comparado');
}

async function ensureRootFolderWithChildren(rootName, childNames) {
  const created = [];
  let rootFolder = await getDriveFolderByName(null, rootName);
  if (!rootFolder) {
    const createdRoot = await postWithRetry(`${BACKEND_URL}/drive/create-folder`, {
      sessionId: store.get('sessionId'),
      name: rootName,
      parentId: null
    });
    rootFolder = { id: createdRoot.data.folderId, name: createdRoot.data.folderName || rootName };
    created.push(rootName);
  }

  const ensuredChildren = {};
  for (const childName of childNames) {
    const existing = await getDriveFolderByName(rootFolder.id, childName);
    if (!existing) {
      created.push(`${rootName}/${childName}`);
    }
    ensuredChildren[childName] = existing || await getOrCreateChildFolder(rootFolder.id, childName);
  }

  return { rootFolder, children: ensuredChildren, created };
}

async function ensureStandardFolders() {
  const childNames = ['No procesado', 'No comparado', 'Documentos'];
  const albaranes = await ensureRootFolderWithChildren('Albaranes', childNames);
  const facturas = await ensureRootFolderWithChildren('Facturas', childNames);
  const informesFolders = await ensureInformesFolders();
  const informes = await ensureInformesTrackingFile();
  const created = [
    ...albaranes.created,
    ...facturas.created,
    ...(informesFolders?.created || [])
  ];
  if (informes?.folder?.name && !informes?.file?.id) {
    created.push(`${informes.folder.name}/${LAST_EMAIL_FILE_NAME}`);
  }
  return {
    albaranes,
    facturas,
    informes,
    informesFolders,
    created
  };
}

async function getOrCreateDocumentosFolder(rootFolderName) {
  const rootFolder = await getDriveFolderByName(null, rootFolderName);
  if (!rootFolder) {
    throw new Error(`No se encontró la carpeta "${rootFolderName}" en Drive`);
  }

  return getOrCreateChildFolder(rootFolder.id, 'Documentos');
}

async function moveDriveFileToFolder(fileMeta, targetFolderId, currentFolderId) {
  if (!fileMeta?.id || !targetFolderId) return;
  await moveDriveFileWithBackoff(fileMeta.id, [targetFolderId], currentFolderId ? [currentFolderId] : []);
}

async function moveGeneratedTxtToInformesDocumentos(analysisText, informesSourceFolderIds = [], informesDocumentosFolderId) {
  if (!analysisText || !informesDocumentosFolderId) return;

  const sourceFolderIds = (Array.isArray(informesSourceFolderIds) ? informesSourceFolderIds : [informesSourceFolderIds]).filter(Boolean);
  if (!sourceFolderIds.length) return;

  const payload = buildTxtFilesFromAnalysis(analysisText);
  if (!payload?.files?.length) return;

  const txtFilesByName = new Map();
  for (const folderId of sourceFolderIds) {
    const txtFiles = await findDriveFileInFolder(folderId, '');
    for (const file of txtFiles) {
      if (!file?.id || !file?.name) continue;
      txtFilesByName.set((file.name || '').toLowerCase(), { ...file, sourceFolderId: folderId });
    }
  }

  for (const generated of payload.files) {
    const match = txtFilesByName.get((generated?.name || '').toLowerCase());
    if (match?.id) {
      await moveDriveFileToFolder(match, informesDocumentosFolderId, match.sourceFolderId || null);
    }
  }
}

// COPIA (SOLICITUD CLIENTE): mover SOLO TXT de TOTALES a Documentos-Informes.
// Se mantiene la función original para histórico.
async function moveGeneratedTotalTxtToInformesDocumentos(analysisText, informesSourceFolderIds = [], informesDocumentosFolderId) {
  if (!analysisText || !informesDocumentosFolderId) return;

  const sourceFolderIds = (Array.isArray(informesSourceFolderIds) ? informesSourceFolderIds : [informesSourceFolderIds]).filter(Boolean);
  if (!sourceFolderIds.length) return;

  const payload = buildTxtFilesFromAnalysis(analysisText);
  if (!payload?.files?.length) return;

  const totalFiles = payload.files.filter((generated) => /^total/i.test(String(generated?.name || '').trim()));
  if (!totalFiles.length) return;

  const txtFilesByName = new Map();
  for (const folderId of sourceFolderIds) {
    const txtFiles = await findDriveFileInFolder(folderId, '');
    for (const file of txtFiles) {
      if (!file?.id || !file?.name) continue;
      txtFilesByName.set((file.name || '').toLowerCase(), { ...file, sourceFolderId: folderId });
    }
  }

  for (const generated of totalFiles) {
    const match = txtFilesByName.get((generated?.name || '').toLowerCase());
    if (match?.id) {
      await moveDriveFileToFolder(match, informesDocumentosFolderId, match.sourceFolderId || null);
    }
  }
}

async function moveAlbaranAssetsToDocumentos({
  albaranNum,
  albaranLines,
  albaranesNoComparadoFolderId,
  documentosFolderId
}) {
  if (!documentosFolderId || !albaranesNoComparadoFolderId) return;

  const sourceFileName = albaranLines.find(item => item?.source_file)?.source_file;
  if (sourceFileName) {
    const sourceFiles = await findDriveFileInFolder(albaranesNoComparadoFolderId, sourceFileName);
    const sourceFile = sourceFiles.find(file => (file.name || '').toLowerCase() === sourceFileName.toLowerCase());
    if (sourceFile) {
      await moveDriveFileToFolder(sourceFile, documentosFolderId, albaranesNoComparadoFolderId);
    }
  }
}

async function findDriveFileInFolder(folderId, nameIncludes) {
  const contents = await postWithRetry(`${BACKEND_URL}/drive/list-contents`, {
    sessionId: store.get('sessionId'),
    folderId
  });

  const files = (contents.data?.files || [])
    .filter(item => item.mimeType !== 'application/vnd.google-apps.folder')
    .filter(item => (item.name || '').toLowerCase().includes((nameIncludes || '').toLowerCase()));

  return files;
}

async function downloadDriveFileToString(fileMeta) {
  const { localPath } = await downloadDriveFileToTemp(fileMeta, fileMeta.name);
  const text = fs.readFileSync(localPath, 'utf8');
  try {
    fs.unlinkSync(localPath);
  } catch (e) {}
  return text;
}

async function compareFacturaWithAlbaranes({ facturaAnalysisText, rootFolderName, compareMode = 'totales' }) {
  const parsed = parseFacturaAnalysis(facturaAnalysisText);
  const facturaTotalsByAlbaran = buildFacturaTotalsByAlbaran(parsed);
  const parsedFacturaTotal = parseComparableNumber(parsed?.resumen?.total);
  const facturaTotalFallbackInfo = getTotalFallbackInfoFromResumen(parsed?.resumen || {}, 'factura');
  const totalFallbackWarnings = [];
  if (facturaTotalFallbackInfo.used) {
    totalFallbackWarnings.push(facturaTotalFallbackInfo.warning);
  }
  if (!parsed || !parsed.albaranNumbers.length) {
    return {
      ok: false,
      pending: true,
      needsReview: true,
      message: 'No se detectaron referencias de albarán fiables en la factura.',
      issues: [],
      matchedAlbaranes: [],
      expectedAlbaranes: [],
      missingAlbaranes: [],
      incongruentAlbaranes: [],
      incongruentAlbaranDocs: [],
      congruentAlbaranDocs: [],
      facturaTotal: parsedFacturaTotal,
      facturaTotalCalculadoPorSuma: facturaTotalFallbackInfo.used,
      sumatoriaTotalesAlbaranes: null,
      albaranTotalsComparison: [],
      totalFallbackWarnings
    };
  }

  const albaranesRoot = await getDriveFolderByName(null, 'Albaranes');
  if (!albaranesRoot) {
    return { ok: false, message: 'No se encontró la carpeta "Albaranes" en Drive.', issues: [] };
  }

  const albaranesNoComparadoFolder = await getDriveFolderByName(albaranesRoot.id, 'No comparado');
  if (!albaranesNoComparadoFolder) {
    return { ok: false, message: 'No se encontró carpeta No comparado en Drive.', issues: [], matchedAlbaranes: [], expectedAlbaranes: parsed.albaranNumbers };
  }

  const informesNoProcesadoFolder = await getInformesNoProcesadoFolder('Albaranes');
  const informesNoComparadoFolder = await getInformesNoComparadoFolder('Albaranes');
  const facturasInformesNoProcesadoFolder = await getInformesNoProcesadoFolder('Facturas');
  const facturasInformesNoComparadoFolder = await getInformesNoComparadoFolder('Facturas');
  const albaranesInformesDocumentosFolder = await getInformesDocumentosFolder('Albaranes');
  const facturasInformesDocumentosFolder = await getInformesDocumentosFolder('Facturas');

  const documentosFolder = await getOrCreateDocumentosFolder('Albaranes');

  const facturaArticulos = parsed.articulos || [];
  const facturaByAlbaran = new Map();
  facturaArticulos.forEach(item => {
    const num = normalizeAlbaranNumberForMatch(item.num_albaran);
    if (!num) return;
    const list = facturaByAlbaran.get(num) || [];
    list.push(item);
    facturaByAlbaran.set(num, list);
  });

  const overallIssues = [];
  const matchedAlbaranes = [];
  const incongruentAlbaranes = [];
  const incongruentAlbaranDocs = [];
  const congruentAlbaranDocs = [];
  // MODO FORZADO A TOTALES (solicitud cliente):
  // Se mantiene la línea original comentada para referencia.
  // const mode = String(compareMode || '').toLowerCase() === 'totales' ? 'totales' : 'complejo';
  const mode = 'totales';
  const facturaTotal = parseComparableNumber(parsed?.resumen?.total);
  let sumatoriaTotalesAlbaranes = 0;
  let hasMissingAlbaranTotals = false;
  const albaranTotalsComparison = [];
  const albaranDocsByNum = new Map();
  const informesNoProcesadoFiles = await findDriveFileInFolder(informesNoProcesadoFolder.id, '');
  const informesNoComparadoFilesOnly = await findDriveFileInFolder(informesNoComparadoFolder.id, '');
  const informesNoComparadoFiles = [
    ...informesNoProcesadoFiles.map(file => ({ ...file, sourceFolderId: informesNoProcesadoFolder.id })),
    ...informesNoComparadoFilesOnly.map(file => ({ ...file, sourceFolderId: informesNoComparadoFolder.id }))
  ];

  const missingAlbaranes = findMissingExpectedAlbaranes(parsed.albaranNumbers, informesNoComparadoFiles);
  if (missingAlbaranes.length) {
    return {
      ok: false,
      pending: true,
      needsReview: false,
      message: `Factura pendiente: faltan ${missingAlbaranes.length} albarán(es).`,
      issues: [],
      matchedAlbaranes: parsed.albaranNumbers.filter((number) => !missingAlbaranes.includes(number)),
      expectedAlbaranes: parsed.albaranNumbers,
      missingAlbaranes,
      incongruentAlbaranes: [],
      incongruentAlbaranDocs: [],
      congruentAlbaranDocs: [],
      facturaTotal,
      facturaTotalCalculadoPorSuma: facturaTotalFallbackInfo.used,
      sumatoriaTotalesAlbaranes: null,
      albaranTotalsComparison: [],
      totalFallbackWarnings: [...new Set(totalFallbackWarnings)]
    };
  }

  for (const albaranNum of parsed.albaranNumbers) {
    let sourceFile = null;
    const albaranTxt = resolveAlbaranTxtFile(albaranNum, informesNoComparadoFiles);

    // LÓGICA ANTIGUA (NO TOTALES) DESHABILITADA:
    // No se exige .txt de líneas para poder comparar.
    // if (!albaranTxt) {
    //   overallIssues.push(`No se encontró .txt del albarán ${albaranNum} en No comparado.`);
    //   incongruentAlbaranes.push(albaranNum);
    //   continue;
    // }

    const albaranLines = albaranTxt
      ? parseJsonLines(await downloadDriveFileToString(albaranTxt))
      : [];
    const facturaLinesForAlbaran = facturaByAlbaran.get(normalizeAlbaranNumberForMatch(albaranNum)) || [];

    // LÓGICA ANTIGUA (NO TOTALES) DESHABILITADA:
    // if (mode === 'complejo' && !facturaLinesForAlbaran.length) {
    //   overallIssues.push(`No hay artículos de la factura para el albarán ${albaranNum}.`);
    //   incongruentAlbaranes.push(albaranNum);
    //   continue;
    // }

    const sourceFileName = albaranLines.find(item => item?.source_file)?.source_file;
    if (sourceFileName) {
      const sourceFiles = await findDriveFileInFolder(albaranesNoComparadoFolder.id, sourceFileName);
      sourceFile = sourceFiles.find(file => (file.name || '').toLowerCase() === sourceFileName.toLowerCase()) || null;
    }

    const totalTxt = resolveTotalAlbaranTxtFile(albaranNum, informesNoComparadoFiles);
    let totalDetected = null;
    let totalDetectedSinIva = null;
    let totalDetectedFallbackUsed = false;
    let totalDetectedFallbackWarning = null;
    const facturaTotalForAlbaran = facturaTotalsByAlbaran.get(normalizeAlbaranNumberForMatch(albaranNum)) || null;
    if (facturaTotalForAlbaran?.totalEstimado) {
      totalFallbackWarnings.push(`${facturaTotalForAlbaran.totalFallbackWarning || buildTotalFallbackWarningLabel('albarán')} Albarán: ${albaranNum} (dentro de la factura).`);
    }
    if (totalTxt) {
      const totalText = await downloadDriveFileToString(totalTxt);
      const extractedTotals = extractTotalsDetectedFromTotalTxtText(totalText);
      totalDetected = extractedTotals.total;
      totalDetectedSinIva = extractedTotals.totalSinIva;
      totalDetectedFallbackUsed = Boolean(extractedTotals.totalFallbackUsed);
      totalDetectedFallbackWarning = extractedTotals.totalFallbackWarning || null;
      if (extractedTotals.totalFallbackUsed) {
        totalFallbackWarnings.push(`${extractedTotals.totalFallbackWarning || buildTotalFallbackWarningLabel('albarán')} Albarán: ${albaranNum}.`);
      }
    }

    albaranTotalsComparison.push({
      albaranNum,
      // Antes solo había "totalFacturaSinIva" (sumando líneas, sin distinguir con/sin IVA).
      // Ahora el backend da directamente ambos, así que "totalFacturaConIva" deja de ser null.
      totalFactura: facturaTotalForAlbaran?.totalConIva ?? null,
      totalFacturaSinIva: facturaTotalForAlbaran?.totalSinIva ?? null,
      totalFacturaConIva: facturaTotalForAlbaran?.totalConIva ?? null,
      totalAlbaranDetectado: totalDetected,
      totalAlbaranDetectadoSinIva: totalDetectedSinIva,
      totalAlbaranDetectadoConIva: totalDetected,
      totalAlbaranCalculadoPorSuma: totalDetectedFallbackUsed,
      totalAlbaranFallbackWarning: totalDetectedFallbackWarning,
      albaranSourceFileName: sourceFile?.name || sourceFileName || null
    });

    albaranDocsByNum.set(albaranNum, {
      albaranNum,
      fileId: sourceFile?.id || null,
      fileName: sourceFile?.name || sourceFileName || null,
      url: sourceFile?.id ? buildDriveFileLink(sourceFile.id) : null,
      totalDetected
    });

    if (mode === 'totales') {
      if (!totalTxt) {
        hasMissingAlbaranTotals = true;
        overallIssues.push(`No se encontró Total${albaranNum}Alb.txt (ni variantes) para comparar por totales.`);
      } else {
        const totalAlbaran = totalDetected;
        if (totalAlbaran === null) {
          hasMissingAlbaranTotals = true;
          overallIssues.push(`Total inválido en ${totalTxt.name || `Total${albaranNum}Alb.txt`}.`);
        } else {
          sumatoriaTotalesAlbaranes += totalAlbaran;
        }
      }
    }

    // LÓGICA ANTIGUA (COMPARACIÓN COMPLEJA POR LÍNEAS) DESHABILITADA:
    // if (mode === 'complejo') {
    //   const facturaMap = aggregateArticles(facturaLinesForAlbaran, 'factura');
    //   const albaranMap = aggregateArticles(albaranLines, 'albaran');
    //   const issues = compareArticleMaps(facturaMap, albaranMap);
    //   if (issues.length) {
    //     overallIssues.push(`Albarán ${albaranNum}:`, ...issues.map(issue => ` - ${issue}`));
    //     incongruentAlbaranes.push(albaranNum);
    //     incongruentAlbaranDocs.push({
    //       albaranNum,
    //       fileId: sourceFile?.id || null,
    //       fileName: sourceFile?.name || sourceFileName || null,
    //       url: sourceFile?.id ? buildDriveFileLink(sourceFile.id) : null,
    //       totalDetected
    //     });
    //   } else {
    //     congruentAlbaranDocs.push({
    //       albaranNum,
    //       fileId: sourceFile?.id || null,
    //       fileName: sourceFile?.name || sourceFileName || null,
    //       url: sourceFile?.id ? buildDriveFileLink(sourceFile.id) : null,
    //       totalDetected
    //     });
    //   }
    // }

    try {
      await moveAlbaranAssetsToDocumentos({
        albaranNum,
        albaranLines,
        albaranesNoComparadoFolderId: albaranesNoComparadoFolder.id,
        documentosFolderId: documentosFolder.id
      });
    } catch (moveError) {
      log.warn('No se pudo mover el documento');
    }

    try {
      // SOLICITUD CLIENTE: NO MOVER .TXT QUE NO SON TOTALES.
      // Se deja comentado para conservar comportamiento anterior.
      // if (albaranTxt?.id) {
      //   await moveDriveFileToFolder(albaranTxt, albaranesInformesDocumentosFolder.id, albaranTxt.sourceFolderId || null);
      // }
      if (totalTxt?.id) {
        await moveDriveFileToFolder(totalTxt, albaranesInformesDocumentosFolder.id, totalTxt.sourceFolderId || null);
      }
    } catch (txtMoveError) {
      log.warn('No se pudieron mover documentos');
    }

    matchedAlbaranes.push(albaranNum);
  }

  if (mode === 'totales') {
    if (facturaTotal === null) {
      overallIssues.push('Total de factura inválido para comparar por totales.');
    }

    if (!hasMissingAlbaranTotals && facturaTotal !== null) {
      // SOLICITUD CLIENTE: comparación EXACTA (sin tolerancia).
      // Se mantiene el enfoque anterior comentado para histórico.
      // const totalTolerance = 0.5;
      // if (!numbersClose(facturaTotal, sumatoriaTotalesAlbaranes, totalTolerance)) {
      const facturaTotalCents = amountToCents(facturaTotal);
      const sumatoriaTotalesAlbaranesCents = amountToCents(sumatoriaTotalesAlbaranes);
      if (
        facturaTotalCents === null
        || sumatoriaTotalesAlbaranesCents === null
        || facturaTotalCents !== sumatoriaTotalesAlbaranesCents
      ) {
        overallIssues.push(
          `Diferencia de totales: factura=${facturaTotal}, suma_albaranes=${sumatoriaTotalesAlbaranes}`
        );
      }
    }

    if (overallIssues.length) {
      const incongruentes = matchedAlbaranes.length ? matchedAlbaranes : parsed.albaranNumbers;
      incongruentAlbaranes.push(...incongruentes);
      for (const num of incongruentes) {
        const doc = albaranDocsByNum.get(num);
        if (doc) incongruentAlbaranDocs.push(doc);
      }
    } else {
      for (const num of matchedAlbaranes) {
        const doc = albaranDocsByNum.get(num);
        if (doc) congruentAlbaranDocs.push(doc);
      }
    }
  }

  try {
    // SOLICITUD CLIENTE: no mover .txt no-total.
    // Se mantiene la llamada anterior comentada para histórico.
    // await moveGeneratedTxtToInformesDocumentos(
    //   facturaAnalysisText,
    //   [facturasInformesNoProcesadoFolder?.id, facturasInformesNoComparadoFolder?.id],
    //   facturasInformesDocumentosFolder?.id
    // );
    await moveGeneratedTotalTxtToInformesDocumentos(
      facturaAnalysisText,
      [facturasInformesNoProcesadoFolder?.id, facturasInformesNoComparadoFolder?.id],
      facturasInformesDocumentosFolder?.id
    );
  } catch (txtMoveError) {
    log.warn('No se pudieron mover los TXT de factura a Documentos-Informes:');
  }

  if (!overallIssues.length) {
    return {
      ok: true,
      pending: false,
      message: 'No se encontraron incongruencias.',
      issues: [],
      matchedAlbaranes,
      expectedAlbaranes: parsed.albaranNumbers,
      missingAlbaranes: [],
      incongruentAlbaranes: [],
      incongruentAlbaranDocs: [],
      congruentAlbaranDocs,
      facturaTotal,
      facturaTotalCalculadoPorSuma: facturaTotalFallbackInfo.used,
      sumatoriaTotalesAlbaranes: mode === 'totales' ? sumatoriaTotalesAlbaranes : null,
      albaranTotalsComparison,
      totalFallbackWarnings: [...new Set(totalFallbackWarnings)]
    };
  }

  return {
    ok: false,
    pending: false,
    message: `Incongruencias encontradas en ${overallIssues.length} línea(s).`,
    issues: overallIssues,
    matchedAlbaranes,
    expectedAlbaranes: parsed.albaranNumbers,
    missingAlbaranes: [],
    incongruentAlbaranes: [...new Set(incongruentAlbaranes)],
    incongruentAlbaranDocs,
    congruentAlbaranDocs,
    facturaTotal,
    facturaTotalCalculadoPorSuma: facturaTotalFallbackInfo.used,
    sumatoriaTotalesAlbaranes: mode === 'totales' ? sumatoriaTotalesAlbaranes : null,
    albaranTotalsComparison,
    totalFallbackWarnings: [...new Set(totalFallbackWarnings)]
  };
}

ipcMain.handle('compare-factura-albaranes', async (event, payload) => {
  throw new Error('La comparación por TXT/Drive está desactivada. La comparación se realiza por base de datos al procesar los documentos.');
});

async function listDriveFilesInNoProcesado(rootFolderName) {
  const rootFolder = await getDriveFolderByName(null, rootFolderName);
  if (!rootFolder) return [];

  const noProcesado = await getDriveFolderByName(rootFolder.id, 'No procesado');
  if (!noProcesado) return [];

  const contents = await postWithRetry(`${BACKEND_URL}/drive/list-contents`, {
    sessionId: store.get('sessionId'),
    folderId: noProcesado.id
  });

  const files = (contents.data?.files || [])
    .filter(item => item.mimeType !== 'application/vnd.google-apps.folder')
    .filter(item => isAllowedExtension(item.name || ''))
    .sort((a, b) => (a.name || '').localeCompare(b.name || ''))
    .map(item => ({
      ...item,
      sourceRoot: rootFolderName,
      noProcesadoId: noProcesado.id
    }));

  return files;
}

async function listDriveFilesInFolder(rootFolderName, childFolderName) {
  const rootFolder = await getDriveFolderByName(null, rootFolderName);
  if (!rootFolder) return [];

  const targetFolder = await getDriveFolderByName(rootFolder.id, childFolderName);
  if (!targetFolder) return [];

  const contents = await postWithRetry(`${BACKEND_URL}/drive/list-contents`, {
    sessionId: store.get('sessionId'),
    folderId: targetFolder.id
  });

  return (contents.data?.files || [])
    .filter(item => item.mimeType !== 'application/vnd.google-apps.folder')
    .filter(item => isAllowedExtension(item.name || ''))
    .sort((a, b) => (a.name || '').localeCompare(b.name || ''))
    .map(item => ({
      ...item,
      sourceRoot: rootFolderName,
      noProcesadoId: targetFolder.id
    }));
}

function buildFacturaAnalysisTextFromResumen(resumenObj = {}) {
  const resumenLine = JSON.stringify(resumenObj || {});
  return [
    '=== ARTÍCULOS POR ALBARÁN (JSON Lines) ===',
    '',
    '=== RESUMEN FACTURA (JSON) ===',
    resumenLine
  ].join('\n');
}

async function loadFacturaAnalysisTextFromInformesNoComparado(fileMeta, informesNoComparadoFolderId) {
  const files = await findDriveFileInFolder(informesNoComparadoFolderId, '');
  const totalFactFiles = files.filter((file) => /^total/i.test(String(file?.name || '').trim()) && /fact\.txt$/i.test(String(file?.name || '').trim()));
  const targetFileName = String(fileMeta?.name || '').trim().toLowerCase();
  const targetBaseName = String(path.basename(fileMeta?.name || '', path.extname(fileMeta?.name || '')) || '').toLowerCase();

  let fallbackByFacturaNum = null;

  for (const txtFile of totalFactFiles) {
    try {
      const text = await downloadDriveFileToString(txtFile);
      const firstLine = String(text || '')
        .split(/\r?\n/)
        .map(line => line.trim())
        .find(Boolean);
      if (!firstLine) continue;

      const resumenObj = JSON.parse(firstLine);
      const sourceFile = String(resumenObj?.source_file || '').trim().toLowerCase();
      const facturaNum = String(resumenObj?.num_factura || '').trim().toLowerCase();

      if (sourceFile && sourceFile === targetFileName) {
        return buildFacturaAnalysisTextFromResumen(resumenObj);
      }

      if (!fallbackByFacturaNum && facturaNum && targetBaseName.includes(facturaNum)) {
        fallbackByFacturaNum = buildFacturaAnalysisTextFromResumen(resumenObj);
      }
    } catch (e) {
      // continuar con siguiente TXT
    }
  }

  if (fallbackByFacturaNum) {
    return fallbackByFacturaNum;
  }

  throw new Error(`No se encontró TXT de informe para factura ${fileMeta?.name || ''}`);
}

function getMissingExpectedAlbaranes(expectedAlbaranes = [], informesAlbaranesFiles = []) {
  return findMissingExpectedAlbaranes(expectedAlbaranes, informesAlbaranesFiles);
}

async function forcePendingFacturasComparison(trigger = 'manual') {
  const sessionId = store.get('sessionId');
  if (!sessionId) {
    return {
      totalFacturas: 0,
      compared: 0,
      failed: 0,
      message: 'No hay sesión activa para comparar pendientes.'
    };
  }

  const standard = await ensureStandardFolders();
  const facturasNoComparadoId = standard?.facturas?.children?.['No comparado']?.id || null;
  const facturasDocumentosId = standard?.facturas?.children?.Documentos?.id || null;
  const albaranesNoComparadoId = standard?.albaranes?.children?.['No comparado']?.id || null;
  const albaranesDocumentosId = standard?.albaranes?.children?.Documentos?.id || null;

  const response = await postWithRetry(`${BACKEND_URL}/documents/invoices/compare-pending-database`, {
    sessionId,
    limit: 200
  }, { timeout: 120000, retries: 1 });
  const comparison = response.data || {};
  const comparedItems = Array.isArray(comparison.comparedItems) ? comparison.comparedItems : [];

  for (const item of comparedItems) {
    const result = item?.result || {};
    if (item?.invoice?.driveFileId && facturasDocumentosId && facturasNoComparadoId) {
      await moveDriveFileWithBackoff(item.invoice.driveFileId, [facturasDocumentosId], [facturasNoComparadoId]);
    }

    const albaranDocs = [
      ...(Array.isArray(result.congruentAlbaranDocs) ? result.congruentAlbaranDocs : []),
      ...(Array.isArray(result.incongruentAlbaranDocs) ? result.incongruentAlbaranDocs : [])
    ];
    const moved = new Set();
    for (const albaran of albaranDocs) {
      if (!albaran?.fileId || moved.has(albaran.fileId) || !albaranesDocumentosId || !albaranesNoComparadoId) continue;
      moved.add(albaran.fileId);
      await moveDriveFileWithBackoff(albaran.fileId, [albaranesDocumentosId], [albaranesNoComparadoId]);
    }
  }

  const message = `Comparación por BBDD completada: ${comparison.compared || 0} factura(s) comparada(s), ${comparison.pending || 0} pendiente(s), ${comparison.review || 0} para revisión y ${comparison.failed || 0} con error.`;
  emitToRenderer('startup-status', { message });
  return {
    totalFacturas: comparison.total || 0,
    compared: comparison.compared || 0,
    waiting: (comparison.pending || 0) + (comparison.review || 0),
    failed: comparison.failed || 0,
    message
  };

  /*
   * Lógica histórica TXT/Drive retirada del flujo activo. Se conserva
   * temporalmente como referencia hasta eliminar definitivamente las ayudas
   * de Informes; nunca debe volver a ejecutarse para comparar documentos.
   *

  const facturasNoComparado = await listDriveFilesInFolder('Facturas', 'No comparado');
  const albaranesNoComparado = await listDriveFilesInFolder('Albaranes', 'No comparado');
  const totalFacturas = facturasNoComparado.length;

  if (!totalFacturas) {
    const message = 'No hay facturas pendientes en Facturas/No comparado.';
    emitToRenderer('startup-status', { message });
    return { totalFacturas: 0, compared: 0, failed: 0, message };
  }

  const standard = await ensureStandardFolders();
  const facturasNoComparadoId = standard?.facturas?.children?.['No comparado']?.id || null;
  const facturasDocumentosId = standard?.facturas?.children?.Documentos?.id || null;
  const facturasInformesNoComparadoId = standard?.informesFolders?.bySourceRoot?.Facturas?.noComparado?.id || null;

  let compared = 0;
  let waiting = 0;
  let failed = 0;
  const comparedFileNames = [];
  const waitingFileNames = [];
  const failedFileNames = [];

  emitToRenderer('startup-status', {
    message: `Forzando comparación de ${totalFacturas} factura(s) pendiente(s)...`
  });

  for (let idx = 0; idx < facturasNoComparado.length; idx += 1) {
    const fileMeta = facturasNoComparado[idx];
    const queueId = `force-compare-${Date.now()}-${idx}-${Math.random().toString(16).slice(2)}`;
    const fileName = fileMeta?.name || 'Factura';

    emitToRenderer('queue-event', {
      type: 'init',
      id: queueId,
      fileName,
      source: trigger,
      docType: 'factura'
    });

    try {
      emitToRenderer('startup-status', {
        message: `Comparando factura pendiente ${fileName} (${idx + 1}/${totalFacturas})`
      });

      // SOLICITUD CLIENTE:
      // - Si la factura ya está en No comparado, usar su TXT ya generado en Informes/No comparado.
      // - No volver a pasar por IA.
      const analysisText = await loadFacturaAnalysisTextFromInformesNoComparado(fileMeta, facturasInformesNoComparadoId);
      const parsedFactura = parseFacturaAnalysis(analysisText);

      // Primero factura -> después comprobar existencia de albaranes esperados.
      const informesAlbaranesNoComparado = await getInformesNoComparadoFolder('Albaranes');
      const informesAlbaranesFiles = await findDriveFileInFolder(informesAlbaranesNoComparado.id, '');
      const expectedAlbaranes = Array.isArray(parsedFactura?.albaranNumbers) ? parsedFactura.albaranNumbers : [];
      const missingAlbaranes = getMissingExpectedAlbaranes(expectedAlbaranes, informesAlbaranesFiles);

      if (missingAlbaranes.length) {
        await persistInvoiceComparisonStatus({
          driveFileId: fileMeta?.id || null,
          status: 'pending',
          result: { expectedAlbaranes, missingAlbaranes, trigger }
        });
        emitToRenderer('queue-event', {
          type: 'step',
          id: queueId,
          step: 'Finalizado',
          fileName
        });
        waiting += 1;
        waitingFileNames.push(fileName);
        continue;
      }

      emitToRenderer('queue-event', {
        type: 'step',
        id: queueId,
        step: 'Comparando',
        fileName
      });
      const compareResult = await compareFacturaWithAlbaranes({
        facturaAnalysisText: analysisText,
        rootFolderName: 'Facturas',
        compareMode: 'totales'
      });
      await persistInvoiceComparisonStatus({
        driveFileId: fileMeta?.id || null,
        status: compareResult?.needsReview ? 'review' : (compareResult?.ok ? 'matched' : 'mismatch'),
        result: compareResult
      });
      if (compareResult?.needsReview) {
        emitToRenderer('queue-event', {
          type: 'step',
          id: queueId,
          step: 'Esperando revisión',
          fileName
        });
        waiting += 1;
        waitingFileNames.push(fileName);
        continue;
      }
      emitToRenderer('queue-event', {
        type: 'step',
        id: queueId,
        step: 'Comparado',
        fileName
      });

      emitToRenderer('queue-event', {
        type: 'step',
        id: queueId,
        step: 'Email',
        fileName
      });
      const facturaRef = getFacturaReferenceForEmail(analysisText, fileName || 'XX');
      const albaranesLabel = getComparedAlbaranesLabel(compareResult);
      const facturaTotalLabel = formatAmountEuro(parseComparableNumber(compareResult?.facturaTotal));
      const albaranesTotalLabel = formatAmountEuro(parseComparableNumber(compareResult?.sumatoriaTotalesAlbaranes));

      const emailPayload = buildComparisonEmailPayload({
        compareResult,
        fileName,
        facturaRef,
        albaranesLabel,
        facturaTotalLabel,
        albaranesTotalLabel,
        facturaDriveLink: buildDriveFileLink(fileMeta?.id || null)
      });
      await sendEmailNotification(emailPayload.subject, emailPayload.text, emailPayload.html);

      const shouldMoveFactura = compareResult?.ok
        || (Array.isArray(compareResult?.matchedAlbaranes) && compareResult.matchedAlbaranes.length > 0);
      if (shouldMoveFactura && fileMeta?.id && facturasDocumentosId && facturasNoComparadoId) {
        await moveDriveFileWithBackoff(fileMeta.id, [facturasDocumentosId], [facturasNoComparadoId]);
      }

      compared += 1;
      comparedFileNames.push(fileName);
    } catch (error) {
      failed += 1;
      failedFileNames.push(fileName);
      emitToRenderer('queue-event', {
        type: 'error',
        id: queueId,
        message: error?.message || 'Error comparando factura pendiente'
      });
    }
  }

  const message = `Comparación forzada completada: ${compared}/${totalFacturas} factura(s) comparada(s), ${waiting} en espera de albaranes y ${failed} con error. Albaranes disponibles en No comparado: ${albaranesNoComparado.length}.`;
  emitToRenderer('startup-status', { message });

  return {
    totalFacturas,
    compared,
    waiting,
    failed,
    comparedFileNames,
    waitingFileNames,
    failedFileNames,
    availableAlbaranes: albaranesNoComparado.length,
    message
  };
  */
}

async function scanNoProcesado(trigger = 'startup') {
  mainLog('info', 'scanNoProcesado:start', {
    trigger,
    inProgress: startupScanState.inProgress,
    completed: startupScanState.completed
  });
  if (startupScanState.inProgress) return;
  if (startupScanState.completed && trigger !== 'manual' && trigger !== 'login') return;

  startupScanState.inProgress = true;
  await waitForWindowReady();

  const sessionId = store.get('sessionId');
  if (!sessionId) {
    emitToRenderer('startup-status', {
      message: 'No hay sesión activa; no se puede procesar No procesado.'
    });
    startupScanState.inProgress = false;
    startupScanState.waitingForSession = true;
    mainLog('warn', 'scanNoProcesado:no-session');
    return;
  }

  try {
    await refreshSessionTokens('primary');
    await ensureStandardFolders();
  } catch (error) {
    if (error?.response?.status === 401) {
      store.delete('sessionId');
      emitToRenderer('startup-status', {
        message: 'Sesión caducada. Inicia sesión de nuevo para procesar No procesado.'
      });
      startupScanState.inProgress = false;
      startupScanState.waitingForSession = true;
      mainLog('warn', 'scanNoProcesado:session-expired');
      return;
    }
  }

  emitToRenderer('startup-status', { message: 'Revisando carpeta Albaranes (1/2)' });
  const albaranesFiles = await listDriveFilesInNoProcesado('Albaranes');

  emitToRenderer('startup-status', { message: 'Revisando carpeta Facturas (2/2)' });
  const facturasFiles = await listDriveFilesInNoProcesado('Facturas');

  // Flujo unificado solicitado: primero facturas, luego albaranes.
  const allFiles = [...facturasFiles, ...albaranesFiles];
  mainLog('info', 'scanNoProcesado:files-found', {
    trigger,
    albaranes: albaranesFiles.length,
    facturas: facturasFiles.length,
    total: allFiles.length
  });
  if (allFiles.length === 0) {
    emitToRenderer('startup-status', { message: 'No se encontraron archivos en No procesado. Revisando pendientes de comparación...' });
    try {
      await forcePendingFacturasComparison('startup-auto');
    } catch (error) {
      log.warn('No se pudo ejecutar comparación forzada sin archivos nuevos:');
    }
    startupScanState.inProgress = false;
    startupScanState.completed = true;
    startupScanState.waitingForSession = false;
    mainLog('info', 'scanNoProcesado:no-files');
    return;
  }

  emitToRenderer('startup-status', {
    message: `Encontrados ${allFiles.length} nuevos archivos en No procesado.`
  });

  let idx = 0;
  for (const fileMeta of allFiles) {
    idx += 1;
    const queueId = `startup-${idx}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const fileName = fileMeta?.name || 'Archivo';
    emitToRenderer('startup-status', {
      message: `Analizando ${fileName} (${idx}/${allFiles.length})`
    });

    try {
      const noComparado = await getOrCreateNoComparadoFolder(fileMeta?.sourceRoot || 'Albaranes');
      await processNoProcesadoFileWithEvents(fileMeta, queueId, {
        pipeline: {
          sourceToFolderId: noComparado?.id || null
        }
      });
    } catch (error) {
      emitToRenderer('queue-event', {
        type: 'error',
        id: queueId,
        message: error.message || 'Error desconocido'
      });
      log.error('Error procesando archivo en scan inicial:');
    }
  }

  try {
    await forcePendingFacturasComparison('startup-auto');
  } catch (error) {
    log.warn('No se pudo ejecutar comparación forzada tras scan inicial:');
  }

  emitToRenderer('startup-status', { message: 'Análisis inicial completado.' });
  startupScanState.inProgress = false;
  startupScanState.completed = true;
  startupScanState.waitingForSession = false;
  mainLog('info', 'scanNoProcesado:done', { processed: allFiles.length });
}

// Cerrar sesión
ipcMain.handle('logout', async () => {
  activeProgressScope = null;
  const sessionId = store.get('sessionId');
  const refreshToken = store.get('refreshToken') || null;

  try {
    await postWithRetry(`${BACKEND_URL}/auth/logout`, {
      sessionId,
      refreshToken
    }, { allowAuthRefresh: false });
  } catch (error) {
    console.error('Error en logout:');
  }

  store.clear();
  stopBillingMonitor();
  app.relaunch();
  app.quit();
});

async function ensureBillingSessionReady() {
  const mode = store.get('billingMode');

  if (!mode) return null;

  if (mode === 'same') {
    const primarySessionId = store.get('sessionId');
    if (!primarySessionId) return null;
    store.set('billingSessionId', primarySessionId);
    return primarySessionId;
  }

  let billingSessionId = store.get('billingSessionId');

  if (billingSessionId) {
    try {
      await refreshSessionTokens('billing');
      return store.get('billingSessionId') || billingSessionId;
    } catch (e) {
      billingSessionId = null;
      store.delete('billingSessionId');
    }
  }

  return null;
}

async function listBillingInvoiceAttachments(sessionId) {
  const response = await postWithRetry(`${BACKEND_URL}/gmail/invoice-attachments`, {
    sessionId,
    maxResults: 500
  }, { timeout: 60000, retries: 1 });
  return Array.isArray(response?.data?.attachments) ? response.data.attachments : [];
}

async function markBillingMessagesRead(sessionId, messageIds = []) {
  if (!messageIds.length) return;
  await postWithRetry(`${BACKEND_URL}/gmail/mark-read`, {
    sessionId,
    messageIds
  }, { retries: 1 });
}

function attachmentToTempFile(attachment = {}) {
  const ext = path.extname(attachment.filename || '').toLowerCase();
  if (!BILLING_EMAIL_ALLOWED_EXTENSIONS.includes(ext)) {
    throw new Error('Extensión no permitida para monitor de facturas');
  }

  const tempDir = path.join(app.getPath('temp'), 'billing-attachments');
  fs.mkdirSync(tempDir, { recursive: true });
  const safeName = sanitizeFileName(attachment.filename || `adjunto${ext || '.pdf'}`) || `adjunto${ext || '.pdf'}`;
  const fullPath = path.join(tempDir, `${Date.now()}-${safeName}`);
  const buffer = Buffer.from(attachment.dataBase64 || '', 'base64');
  fs.writeFileSync(fullPath, buffer);
  return fullPath;
}

async function processBillingAttachmentAsFactura(attachment) {
  const sessionId = store.get('sessionId');
  if (!sessionId) {
    throw new Error('No hay sesión principal para procesar factura');
  }

  const queueId = `billing-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const queueFileName = attachment?.filename || 'Factura (email)';
  emitToRenderer('queue-event', {
    type: 'init',
    id: queueId,
    fileName: queueFileName,
    source: 'billing-email',
    docType: 'factura',
    steps: ['Subiendo', 'IA', 'Comparando', 'comparado', 'email']
  });

  const standard = await ensureStandardFolders();
  const facturasNoProcesadoId = standard?.facturas?.children?.['No procesado']?.id;
  const facturasNoComparadoId = standard?.facturas?.children?.['No comparado']?.id;
  const facturasDocumentosId = standard?.facturas?.children?.['Documentos']?.id;
  if (!facturasNoProcesadoId || !facturasNoComparadoId) {
    throw new Error('No se pudieron preparar carpetas Facturas');
  }

  const localPath = attachmentToTempFile(attachment);

  try {
    emitToRenderer('queue-event', { type: 'step', id: queueId, step: 'Subiendo' });
    const uploaded = await uploadLocalFileToDrive(sessionId, localPath, facturasNoProcesadoId);
    const uploadedId = uploaded?.file?.id || uploaded?.fileId || uploaded?.id;

    emitToRenderer('queue-event', { type: 'step', id: queueId, step: 'IA' });
    const analysisResult = await analyzeFileWithBackendIA(
      localPath,
      attachment?.mimeType || '',
      attachment?.filename || path.basename(localPath),
      'factura',
      {
        sourceDriveFileId: uploadedId || null,
        sourceDriveFromFolderId: facturasNoProcesadoId,
        sourceDriveToFolderId: facturasNoComparadoId,
        sourceFileName: attachment?.filename || path.basename(localPath)
      }
    );

    emitToRenderer('queue-event', { type: 'step', id: queueId, step: 'Comparando' });
    const databaseComparison = await postWithRetry(`${BACKEND_URL}/documents/invoices/compare-database`, {
      sessionId,
      driveFileId: uploadedId || null
    }, { timeout: 60000, retries: 1 });
    const compareResult = databaseComparison.data?.result || {};
    emitToRenderer('queue-event', { type: 'step', id: queueId, step: 'comparado' });

    if (facturasDocumentosId && uploadedId) {
      const shouldMoveFactura = !compareResult.pending && !compareResult.needsReview;

      if (shouldMoveFactura) {
        await moveDriveFileWithBackoff(uploadedId, [facturasDocumentosId], [facturasNoComparadoId]);
      }
    }

    if (compareResult && !compareResult.ok) {
      emitToRenderer('queue-event', { type: 'step', id: queueId, step: 'email' });
      const facturaRef = getFacturaReferenceForEmail(
        analysisResult?.analysis || '',
        attachment?.filename || 'XX'
      );
      const albaranesLabel = getComparedAlbaranesLabel(compareResult);
      // SOLICITUD CLIENTE: eliminar bloques no-totales del email.
      // const confidenceLines = buildModelConfidenceEmailLines(analysisResult?.analysis || '');
      // const extractionWarningsLines = buildExtractionWarningsEmailLines(analysisResult?.analysis || '');
      // const criticalAlert = buildCriticalAlertContext(compareResult, analysisResult?.analysis || '');
      const facturaTotalValue = parseComparableNumber(compareResult?.facturaTotal);
      const albaranesTotalValue = parseComparableNumber(compareResult?.sumatoriaTotalesAlbaranes);
      const facturaTotalLabel = formatAmountEuro(facturaTotalValue);
      const albaranesTotalLabel = formatAmountEuro(albaranesTotalValue);
      const facturaDriveLink = buildDriveFileLink(uploadedId);
      const emailPayload = buildComparisonEmailPayload({
        compareResult,
        fileName: attachment?.filename || 'Factura',
        facturaRef,
        albaranesLabel,
        facturaTotalLabel,
        albaranesTotalLabel,
        facturaDriveLink
      });
      await sendEmailNotification(emailPayload.subject, emailPayload.text, emailPayload.html);
      // SOLICITUD CLIENTE: no enviar email adicional por alertas IA/no-totales.
    } else if (compareResult?.ok) {
      emitToRenderer('queue-event', { type: 'step', id: queueId, step: 'email' });
      const facturaRef = getFacturaReferenceForEmail(
        analysisResult?.analysis || '',
        attachment?.filename || 'XX'
      );
      const albaranesLabel = getComparedAlbaranesLabel(compareResult);
      // const confidenceLines = buildModelConfidenceEmailLines(analysisResult?.analysis || '');
      // const extractionWarningsLines = buildExtractionWarningsEmailLines(analysisResult?.analysis || '');
      // const criticalAlert = buildCriticalAlertContext(compareResult, analysisResult?.analysis || '');
      const emailPayload = buildComparisonEmailPayload({
        compareResult,
        fileName: attachment?.filename || 'Factura',
        facturaRef,
        albaranesLabel,
        facturaTotalLabel,
        albaranesTotalLabel,
        facturaDriveLink
      });
      await sendEmailNotification(emailPayload.subject, emailPayload.text, emailPayload.html);
      // SOLICITUD CLIENTE: no enviar email adicional por baja confianza IA.
    }
  } catch (error) {
    emitToRenderer('queue-event', {
      type: 'error',
      id: queueId,
      message: error?.message || 'Error procesando factura de email'
    });
    throw error;
  } finally {
    try {
      if (localPath && fs.existsSync(localPath)) fs.unlinkSync(localPath);
    } catch (e) {}
  }
}

async function runBillingMonitorCycle() {
  if (billingMonitorRunning) return;
  billingMonitorRunning = true;

  mainLog('info', 'runBillingMonitorCycle:start');

  try {
    const primarySessionId = store.get('sessionId');
    if (!primarySessionId) return;

    const billingSessionId = await ensureBillingSessionReady();
    if (!billingSessionId) return;

    const lastEmailStateInfo = await readLastProcessedEmailState();
    const tracking = lastEmailStateInfo?.tracking || null;
    const lastEmailState = lastEmailStateInfo?.state || null;
    let startHistoryId = lastEmailState?.historyId || null;

    // Primera ejecución (baseline): guardar el latest historyId y no procesar histórico previo.
    if (!startHistoryId) {
      const latest = await fetchLatestBillingHistoryId(billingSessionId);
      if (!latest?.historyId) {
        return;
      }

      await writeLastProcessedEmailState(tracking, {
        historyId: latest.historyId,
        messageId: latest.messageId,
        internalDate: latest.internalDate,
        subject: null,
        from: null,
        date: null
      });
      return;
    }

    let historyPayload;
    try {
      historyPayload = await listBillingHistoryAttachments(billingSessionId, startHistoryId);
    } catch (error) {
      const status = Number(error?.response?.status);
      const code = error?.response?.data?.code;
      // startHistoryId caducado: re-baseline silencioso.
      if (status === 410 || code === 'HISTORY_ID_EXPIRED') {
        const latest = await fetchLatestBillingHistoryId(billingSessionId);
        if (latest?.historyId) {
          await writeLastProcessedEmailState(tracking, {
            historyId: latest.historyId,
            messageId: latest.messageId,
            internalDate: latest.internalDate,
            subject: null,
            from: null,
            date: null
          });
        }
        return;
      }
      throw error;
    }

    const attachments = Array.isArray(historyPayload?.attachments) ? historyPayload.attachments : [];
    const newestHistoryId = historyPayload?.newestHistoryId || startHistoryId;

    // Aunque no haya adjuntos nuevos, avanzar el historyId para no repetir eventos.
    if (!attachments.length) {
      if (newestHistoryId && newestHistoryId !== startHistoryId) {
        await writeLastProcessedEmailState(tracking, {
          historyId: newestHistoryId,
          messageId: lastEmailState?.messageId || null,
          internalDate: lastEmailState?.internalDate || null,
          subject: lastEmailState?.subject || null,
          from: lastEmailState?.from || null,
          date: lastEmailState?.date || null
        });
      }
      mainLog('info', 'runBillingMonitorCycle:no-new-attachments', {
        newestHistoryId,
        startHistoryId
      });
      return;
    }

    mainLog('info', 'runBillingMonitorCycle:attachments-found', {
      totalAttachments: attachments.length,
      startHistoryId,
      newestHistoryId
    });

    const grouped = new Map();
    attachments.forEach(item => {
      const key = item.messageId || `${Date.now()}-${Math.random()}`;
      if (!grouped.has(key)) {
        grouped.set(key, {
          messageId: item.messageId || null,
          historyId: item.historyId ? String(item.historyId) : null,
          internalDate: item.internalDate ? Number(item.internalDate) : null,
          subject: item.subject || null,
          from: item.from || null,
          date: item.date || null,
          attachments: []
        });
      }
      const current = grouped.get(key);
      current.attachments.push(item);
      if (!current.historyId && item.historyId) {
        current.historyId = String(item.historyId);
      }
      if (!current.internalDate && item.internalDate) {
        current.internalDate = Number(item.internalDate);
      }
    });

    const messages = Array.from(grouped.values())
      .sort((a, b) => Number(a.internalDate || 0) - Number(b.internalDate || 0));
    for (const messageInfo of messages) {
      let ok = true;
      for (const attachment of messageInfo.attachments || []) {
        try {
          await processBillingAttachmentAsFactura(attachment);
        } catch (error) {
          ok = false;
          log.error('Error procesando adjunto de facturas por email:');
        }
      }

      if (ok && messageInfo.messageId) {
        await markBillingMessagesRead(billingSessionId, [messageInfo.messageId]);
        await writeLastProcessedEmailState(tracking, {
          ...messageInfo,
          historyId: messageInfo.historyId || newestHistoryId
        });
      }

      await sleep(BILLING_PROCESS_DELAY_MS);
    }

    // Garantía final: persistir siempre el último historyId conocido del ciclo.
    await writeLastProcessedEmailState(tracking, {
      historyId: newestHistoryId,
      messageId: lastEmailState?.messageId || null,
      internalDate: lastEmailState?.internalDate || null,
      subject: lastEmailState?.subject || null,
      from: lastEmailState?.from || null,
      date: lastEmailState?.date || null
    });
  } catch (error) {
    log.error('Error en ciclo del monitor de facturas por email:');
    mainLog('error', 'runBillingMonitorCycle:error', serializeError(error));
  } finally {
    billingMonitorRunning = false;
    mainLog('info', 'runBillingMonitorCycle:finish');
  }
}

function startBillingMonitor() {
  // Proceso de lectura de emails de facturas deshabilitado por solicitud.
  // No se elimina, se deja comentado.
  /*
  if (billingMonitorInterval) return;
  billingMonitorInterval = setInterval(() => {
    runBillingMonitorCycle();
  }, BILLING_POLL_INTERVAL_MS);
  runBillingMonitorCycle();
  */
}

function stopBillingMonitor() {
  if (billingMonitorInterval) {
    clearInterval(billingMonitorInterval);
    billingMonitorInterval = null;
  }
  billingMonitorRunning = false;
}
