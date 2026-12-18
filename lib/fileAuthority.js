'use strict';
// Only trusted main-process selection handlers call issue()/recover(). The UI
// receives a display name and a random ticket, never an API to register a path.
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');
const { createWriteStream } = require('node:fs');
const terminal = new Set(['Cancelado', 'Completado', 'Error']);
const allowed = /\.(pdf|jpe?g|png|bmp|tiff?|txt)$/i;
const validId = id => typeof id === 'string' && /^[\w-]{1,200}$/.test(id);
function checkpoint(i) {
  return !!(i.jobId || i.analysisResult?.success || i.preparedItem?.uploadedFileId);
}
function digest(i) { return i.uploadRef?.fileSha256 || i.preparedItem?.fileSha256 || i.fileSha256; }
async function verifiedPath(p, allowMapping = false) {
  const real = await fs.realpath(p);
  if (path.relative(real, p) === '') return real;
  // Only the drive root may translate to UNC. Never infer a mapping from the file itself.
  if (allowMapping && process.platform === 'win32' && /^[a-z]:\\/i.test(p) && !p.split(/[\\/]/).includes('..')) {
    const root = await fs.realpath(p.slice(0, 3));
    if (/^\\\\[^\\?.][^\\]*\\[^\\]+/.test(root) && path.relative(path.join(root, p.slice(3)), real) === '') return real;
  }
  throw Error('Ruta no autorizada');
}
async function inspect(p, dest) {
  const real = await verifiedPath(p);
  if (!(await fs.lstat(p)).isFile() || !allowed.test(p)) throw Error('Archivo no autorizado');
  const fd = await fs.open(real, 'r');
  try {
    const stat = await fd.stat();
    if (!stat.isFile()) throw Error('Se requiere un archivo normal');
    const hash = crypto.createHash('sha256');
    const stream = fd.createReadStream({autoClose:false});
    if (dest) await pipeline(stream, new Transform({transform(chunk, _, cb) { hash.update(chunk); cb(null, chunk); }}), createWriteStream(dest,{flags:'wx',mode:0o600}));
    else for await (const chunk of stream) hash.update(chunk);
    return { path: real, size: stat.size, hash: hash.digest('hex') };
  } finally { await fd.close(); }
}
async function selectedFiles(paths, folders, onUnsupported, onUnavailable) {
  const found = new Set(); const pending = [...new Set(paths)]; const seen = new Set();
  while (pending.length) {
    const p = pending.pop(); if (seen.has(p)) continue; seen.add(p);
    if (seen.size > 20000) throw Error('Selecciona menos archivos a la vez');
    try {
      const st = await fs.lstat(p);
      if (st.isSymbolicLink()) { onUnavailable?.(); continue; }
      // Pin the destination now. Subsequent reads must never translate a saved drive again.
      const real = await verifiedPath(p, true);
      if (folders && st.isDirectory()) { for (const e of await fs.readdir(real)) pending.push(path.join(real,e)); }
      else if (st.isFile()) {
        if (allowed.test(p)) found.add(real);
        else onUnsupported?.(path.basename(p));
      } else onUnavailable?.();
    } catch { onUnavailable?.(); }
  }
  return [...found].reverse();
}
function createAuthority(store) {
  const fresh = new Map();
  const key = (s,q) => { if (!validId(s) || !validId(q)) throw Error('Identificador inválido'); return `grants.${s}.${q}`; };
  const ticket = name => `selection/${crypto.randomUUID()}/${path.basename(name)}`;
  function get(s,q) { return store.get(key(s,q), null); }
  async function issue(s, paths, folders = false, guard = () => {}) {
    const tickets = [], omitted = { count: 0, names: [], hasZip: false };
    const unavailable = () => { omitted.unavailable = (omitted.unavailable ?? 0) + 1; };
    const files = await selectedFiles(paths, folders, name => {
      omitted.count++;
      if (omitted.names.length < 5) omitted.names.push(name);
      if (/\.zip$/i.test(name)) omitted.hasZip = true;
    }, unavailable);
    for (const p of files) {
      let g;
      try { g = await inspect(p); } catch { unavailable(); continue; }
      guard(); g.ticket = ticket(p); fresh.set(g.ticket, {s,g}); tickets.push(g.ticket);
    }
    guard();
    return { tickets, omitted };
  }
  function bind(s,q,t) {
    const row=fresh.get(t); if (!row || row.s!==s || get(s,q)) throw Error('Selección no válida');
    store.set(key(s,q),row.g); fresh.delete(t); return row.g;
  }
  function grant(s,q,t) { const g=get(s,q); if (!g || g.ticket!==t) throw Error('Recupera el archivo desde el selector nativo'); return g; }
  async function snapshot(s,q,t,fn) {
    const g=grant(s,q,t); const dir=await fs.mkdtemp(path.join(os.tmpdir(),'driveshare-read-')); const dest=path.join(dir,'source'+path.extname(g.path));
    try {
      const copy=await inspect(g.path,dest);
      if (copy.hash!==g.hash || copy.size!==g.size) throw Error('El archivo seleccionado ha cambiado');
      return await fn(dest);
    } finally { await fs.rm(dir,{recursive:true,force:true}); }
  }
  async function recover(s,items,paths,eligible) {
    const byHash=new Map(), selected=new Map(); let ignored=0;
    for(const i of items) { const h=digest(i) || get(s,i.queueId)?.hash; if(terminal.has(i.status)||checkpoint(i)||!h) continue; byHash.set(h,[...(byHash.get(h)||[]),i]); }
    const filesToCheck=await selectedFiles(paths,false);
    ignored=new Set(paths).size-filesToCheck.length;
    for(const p of filesToCheck) {
      try { const g=await inspect(p); selected.set(g.hash,[...(selected.get(g.hash)||[]),g]); } catch { ignored++; }
    }
    const matched=[];
    for(const [h,files] of selected) {
      const rows=byHash.get(h)||[];
      if(files.length!==1 || rows.length!==1 || !eligible(rows[0])) { ignored+=files.length; continue; }
      const row=rows[0], g=files[0]; g.ticket=ticket(row.fileName || g.path); store.set(key(s,row.queueId),g); matched.push(row.queueId);
    }
    return {matched,ignored};
  }
  async function available(g) { try { return (await inspect(g.path)).hash===g.hash; } catch { return false; } }
  return { issue,bind,get,grant,snapshot,recover,available,clear:()=>fresh.clear(),revoke:(s,q)=>store.delete(key(s,q)) };
}
module.exports={createAuthority,checkpoint,digest,terminal,validId};
