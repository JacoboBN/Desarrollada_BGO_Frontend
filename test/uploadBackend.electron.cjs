'use strict';
// Launched by the disposable backend fixture. Local HTTP, real main/preload/UI,
// no HTTP adapter or Google login. Seed only a new test profile.
const {app,BrowserWindow,dialog}=require('electron');
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const origin=process.env.BGO_UPLOAD_TEST_ORIGIN,profile=process.argv[2];
assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
process.env.BACKEND_URL=origin;process.env.ENABLE_STARTUP_NO_PROCESADO_SCAN='false';
app.setPath('userData',profile);app.disableHardwareAcceleration();
const store=new (require('electron-store'))();
store.set(JSON.parse(fs.readFileSync(path.join(profile,'credentials.json'))));
const doc=path.join(profile,'document.txt');fs.writeFileSync(doc,'documento de prueba');
dialog.showOpenDialog=async()=>({canceled:false,filePaths:[doc]});
dialog.showMessageBox=async()=>({response:0});
require('electron-updater').autoUpdater.checkForUpdatesAndNotify=async()=>null;
const ready=new Promise(resolve=>app.once('browser-window-created',(_,w)=>{w.hide();w.webContents.once('did-finish-load',()=>resolve(w));}));
setTimeout(()=>app.exit(2),40000).unref();
(async()=>{
  require('../main');const win=await ready;assert.ok(win instanceof BrowserWindow);assert.equal(win.webContents.getLastWebPreferences().sandbox,true);
  const result=await win.webContents.executeJavaScript(`(async()=>{
    const {scope}=await driveShare['analysis-progress-load']();const [ticket]=await driveShare['select-file']();
    const key='electron-upload';await driveShare['analysis-progress-save'](scope,key,{filePath:ticket,status:'En cola'});
    const hash=await driveShare['calculate-file-hash'](ticket,'document.txt','text/plain',key);
    const send=()=>driveShare['upload-file'](ticket,'folder',{scope,queueId:key,mimeType:'text/plain',...hash});
    return [(await send()).file.id,(await send()).file.id];
  })()`);
  assert.deepEqual(result,['reservedElectron','reservedElectron']);console.log('PASS Electron '+process.versions.electron+' upload and resume');app.exit(0);
})().catch(e=>{console.error(e.message);app.exit(1);});