'use strict';
// Launched by the disposable backend fixture. Local HTTP, real main/preload/UI,
// no HTTP adapter or Google login. Seed only a new test profile.
const {app,BrowserWindow,dialog}=require('electron');
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const origin=process.env.BGO_UPLOAD_TEST_ORIGIN,profile=process.argv[2];
const mode=process.argv[3]||'expiry';assert.ok(['expiry','before','after'].includes(mode));
assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
process.env.BACKEND_URL=origin;process.env.ENABLE_STARTUP_NO_PROCESADO_SCAN='false';
app.setPath('userData',profile);app.disableHardwareAcceleration();
const store=new (require('electron-store'))();
store.set(JSON.parse(fs.readFileSync(path.join(profile,'credentials.json'))));
const doc=path.join(profile,'document.txt');fs.writeFileSync(doc,mode==='expiry'?'documento de prueba':'QA bytes '+mode);
dialog.showOpenDialog=async()=>({canceled:false,filePaths:[doc]});
dialog.showMessageBox=async()=>({response:0});
require('electron-updater').autoUpdater.checkForUpdatesAndNotify=async()=>null;
// Only synthetic fixture event types: never print request/response bodies or headers.
require('axios').interceptors.response.use(r=>r,e=>{
  const p=new URL(e.config.url).pathname;
  if(['/auth/verify','/drive/reserve','/drive/reserved/status','/drive/reserved/upload'].includes(p))
    console.error(`QA:${p} ${e.response?.status||0} ${e.code==='ECONNRESET'?'reset':'other'} reused=${!!e.request?.reusedSocket}`);
  return Promise.reject(e);
});
const ready=new Promise(resolve=>app.once('browser-window-created',(_,w)=>{w.hide();w.webContents.once('did-finish-load',()=>resolve(w));}));
setTimeout(()=>app.exit(2),40000).unref();
(async()=>{
  require('../main');const win=await ready;assert.ok(win instanceof BrowserWindow);assert.equal(win.webContents.getLastWebPreferences().sandbox,true);
  const js=source=>win.webContents.executeJavaScript(source);
  const {scope,key}=await js(`(async()=>{
    const {scope}=await driveShare['analysis-progress-load']();const {tickets:[ticket]}=await driveShare['select-file']();
    const key=${JSON.stringify(mode==='expiry'?'electron-upload':'qa-'+mode)};await driveShare['analysis-progress-save'](scope,key,{filePath:ticket,status:'En cola'});
    const hash=await driveShare['calculate-file-hash'](ticket,'document.txt','text/plain',key);
    window.qaSend=()=>driveShare['upload-file'](ticket,'folder',{scope,queueId:key,mimeType:'text/plain',...hash});
    window.qaAnalyze=()=>driveShare['analyze-files-batch']([{filePath:ticket,queueId:key,originalName:'document.txt'}],'auto',scope);
    return {scope,key};
  })()`);
  const progress=new (require('electron-store'))({name:'analysis-progress'});
  const row=()=>progress.get('queues.'+scope).find(x=>x.queueId===key);
  let first,pending=false;
  try {first=await js('qaSend()');}catch(e){
    assert.match(e.message,/Subida pendiente de confirmar/);
    if(mode==='expiry')assert.match(e.message,/ECONNRESET/);
    pending=true;
  }
  const id=row().uploadRef.driveId;
  assert.equal(row().uploadRef.queueId,key);
  if(mode!=='expiry')assert.ok(pending,'the injected fault must not silently succeed');
  if(pending){assert.ok(!row().preparedItem && !row().jobId);console.log('QA:pending explicit-resume');}
  else assert.equal(first.file.id,id);
  // A second call is a separate, explicit user action, not a transport retry.
  assert.equal((await js('qaSend()')).file.id,id);assert.equal(row().preparedItem.uploadedFileId,id);
  if(mode==='expiry')assert.equal(id,'reservedElectron');
  else {
    assert.equal((await js('qaAnalyze()'))[0].recoverable,true,'lost job acknowledgement');
    const a=(await js('qaAnalyze()'))[0];assert.ok(a.success,a.error);assert.ok(a.analysis);
    const job=row().jobId;assert.ok(job);assert.equal((await js('qaAnalyze()'))[0].analysis,a.analysis);
    assert.equal(row().jobId,job);assert.equal(row().uploadRef.driveId,id);
  }
  console.log('PASS Electron '+process.versions.electron+' upload and resume');app.exit(0);
})().catch(e=>{console.error(e.message);app.exit(1);});