'use strict';
// Real main, preloads and renderers. Only the OS dialogs, browser, updater and
// HTTP transport are stubbed. No real profiles, accounts, or network sockets.
const {app,BrowserWindow,dialog,shell,Notification}=require('electron');
const assert=require('node:assert/strict'), fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const profile=fs.mkdtempSync(path.join(os.tmpdir(),'drive-isolation-'));
app.setPath('userData',profile); app.disableHardwareAcceleration();
process.env.BACKEND_URL='http://127.0.0.1:1';process.env.ENABLE_STARTUP_NO_PROCESADO_SCAN='false';
const axios=require('axios'),{autoUpdater}=require('electron-updater');
autoUpdater.checkForUpdatesAndNotify=async()=>null;
const doc=path.join(profile,'example.pdf');fs.writeFileSync(doc,'test document');
const opened=[],calls=[];let confirmed=false,done=false,cancelMode=false,cancelled=false;
shell.openExternal=async url=>{opened.push(url);};
dialog.showOpenDialog=async(_,options)=>{assert.ok(options.properties.includes('multiSelections'));return {canceled:false,filePaths:[doc]};};
dialog.showMessageBox=async()=>({response:0});
const notices=[];
Notification.isSupported=()=>true;
Notification.prototype.show=function(){notices.push(this);};
Notification.prototype.close=function(){};
let generation=0,rejectedSubmit=false,rejectedPoll=false,submissions=0;
const canary='sentinel-opaque-provider-credential';
const expired=()=>Object.assign(new Error(canary),{response:{status:401,data:{error:canary}}});
axios.defaults.adapter=async config=>{
  const route=new URL(config.url).pathname;calls.push(route);
  const auth={sessionId:'mock-session-'+generation,refreshToken:'mock-refresh',organizationId:'org',email:'test@example.invalid'};
  let data;
  switch(route){
    case '/auth/url': data={authUrl:'https://accounts.google.com/o/oauth2/v2/auth?state=test',sessionId:'mock-flow'};break;
    case '/auth/verify':data=auth;break;
    case '/drive/create-folder':data={folderId:'folder-id',folderName:'Nueva'};break;
    case '/drive/list-folders':data={folders:[]};break;
    case '/drive/delete-file':assert.equal(JSON.parse(config.data).fileId,'reserved');data={success:true};break;
    case '/documents/check-duplicate': {
      const {originalName}=JSON.parse(config.data);
      throw Object.assign(Error('fixture'),{response:{status:originalName==='temporary.pdf'?429:413,data:{}}});
    }
    case '/drive/reserve':data={driveId:'reserved'};break;
    case '/drive/reserved/status':data={file:confirmed?{id:'reserved'}:null};break;
    case '/drive/reserved/upload':{
      const body=await new Promise((resolve,reject)=>{const chunks=[];config.data.on('data',c=>chunks.push(Buffer.from(c)));config.data.on('end',()=>resolve(Buffer.concat(chunks)));config.data.on('error',reject);config.data.resume();});
      assert.ok(body.includes(Buffer.from('test document')));confirmed=true;data={file:{id:'reserved'}};break;
    }
    case '/analyze/document/auto/reserved':
      if(!rejectedSubmit){rejectedSubmit=true;generation++;throw expired();}
      assert.equal(JSON.parse(config.data).sessionId,auth.sessionId);submissions++;data={job_id:'test-job'};break;
    case '/job/test-job':
      assert.equal(config.params,undefined);if(!rejectedPoll){rejectedPoll=true;generation++;throw expired();}
      assert.equal(config.headers.Authorization,'Bearer '+auth.sessionId);
      data=cancelMode?{status:cancelled?'cancelled':'processing'}:done?{status:'done',result:{analysis:'ok'}}:{status:'processing'};done=true;break;
    case '/job/test-job/ack':data={};break;
    case '/job/test-job/cancel':cancelled=true;data={};break;
    default:throw Error(`Unexpected mock route: ${route}`);
  }
  return {status:200,statusText:'OK',headers:{},config,data};
};
const first=new Promise(resolve=>app.once('browser-window-created',(_,w)=>{w.hide();w.webContents.once('did-finish-load',()=>resolve(w));}));
const timer=setTimeout(()=>{console.error('Isolation smoke test timed out');app.exit(1);},45000);
async function run(){
  require('../main.js'); const win=await first;const js=source=>win.webContents.executeJavaScript(source);
  assert.equal(win.webContents.getLastWebPreferences().sandbox,true);
  const rendererLogs=[];win.webContents.on('console-message',details=>rendererLogs.push(details.message));
  await js(`window.dispatchEvent(new ErrorEvent('error',{cancelable:true,message:${JSON.stringify(canary)},error:new Error(${JSON.stringify(canary)})}))`);
  assert.ok(rendererLogs.some(x=>x.includes('window.error')));assert.ok(!rendererLogs.join('\n').includes(canary));
  const login=await js(`driveShare['google-login'](false)`);assert.deepEqual(login,{email:'test@example.invalid'});assert.equal(opened.length,1);
  await js(`window.state=driveShare['analysis-progress-load']()`);
  await js(`(async()=>{window.s=(await window.state).scope;const {tickets:[t]}=await driveShare['select-file']();window.t=t;await driveShare['analysis-progress-save'](s,'q',{filePath:t,status:'En cola'});window.hash=await driveShare['calculate-file-hash'](t,'example.pdf','application/pdf','q');})()`);
  assert.ok(!(await js('t')).includes(profile));
  for (const [file,recoverable] of [['temporary.pdf',true],['oversize.pdf',false]]) {
    assert.equal(await js(`api['check-duplicate-file']({...hash,originalName:${JSON.stringify(file)}}).then(()=>null,e=>e.recoverable)`),recoverable);
  }
  await assert.rejects(js(`driveShare['calculate-file-hash'](${JSON.stringify(doc)},'example.pdf','application/pdf','q')`));
  const res=await js(`driveShare['upload-file'](t,'target',{scope:s,queueId:'q',mimeType:'application/pdf',...hash})`);assert.equal(res.file.id,'reserved');
  // The isolated preload resolves disk-backed Files only on a trusted drop. The
  // UI receives tickets and a basename-only report; a synthetic drop never calls it.
  await js(`window.dropped=[];driveShare.onFilesDropped((id,{tickets,omitted})=>dropped.push([id,tickets,omitted]));const zone=document.querySelector('#upload-drop-zone-files');zone.dispatchEvent(new DragEvent('drop',{bubbles:true,dataTransfer:new DataTransfer()}));`);
  assert.deepEqual(await js('dropped'),[]);
  const xy=await js(`document.getElementById('upload-drop-modal').classList.add('active');const box=document.querySelector('#upload-drop-zone-files').getBoundingClientRect();({x:box.x+5,y:box.y+5})`);
  const dbg=win.webContents.debugger;dbg.attach('1.3');
  const zip=path.join(profile,'historico.ZIP');fs.writeFileSync(zip,'');
  try {for(const type of ['dragEnter','dragOver','drop']) await dbg.sendCommand('Input.dispatchDragEvent',{type,...xy,data:{items:[],files:[doc,zip],dragOperationsMask:1}});} finally {dbg.detach();}
  for(let i=0;i<100 && !(await js('dropped.length'));i++) await new Promise(r=>setTimeout(r,25));
  const drops=await js('dropped');assert.equal(drops[0][0],'upload-drop-zone-files');assert.match(drops[0][1][0],/^selection\//);
  assert.deepEqual(drops[0][2],{count:1,names:['historico.ZIP'],hasZip:true});
  await js(`driveShare['analysis-progress-save'](s,'cancel-q',{filePath:dropped[0][1][0]})`);
  await js(`driveShare['upload-file'](dropped[0][1][0],'target',{scope:s,queueId:'cancel-q',mimeType:'application/pdf',...hash})`);
  fs.unlinkSync(doc);
  await js(`window.steps=[];driveShare['on-queue-event'](e=>steps.push(e.step));window.batch=()=>driveShare['analyze-files-batch']([{filePath:t,queueId:'q',originalName:'example.pdf'}],'auto',s);void 0`);
  const analysis=await js('batch()');assert.equal(analysis[0].analysis,'ok');assert.deepEqual(await js('steps'),['Analizando','Comparando']);
  const again=await js('batch()');assert.equal(again[0].analysis,'ok');assert.equal(submissions,1);assert.ok(rejectedSubmit&&rejectedPoll);
  cancelMode=true;
  await js(`window.cancelResult=driveShare['analyze-files-batch']([{filePath:dropped[0][1][0],queueId:'cancel-q'}],'auto',s);void 0`);
  for(let i=0;i<100 && submissions<2;i++) await new Promise(r=>setTimeout(r,25));
  await js(`driveShare.cancelQueueItem('cancel-q')`);assert.equal((await js('cancelResult'))[0].cancelled,true);assert.ok(cancelled);
  assert.equal((await js(`driveShare['delete-drive-file'](s,'q')`)).success,false);
  assert.equal((await js(`driveShare['delete-drive-file'](s,'cancel-q')`)).success,true);
  assert.equal(calls.filter(route=>route==='/drive/delete-file').length,1);
  assert.equal((await js(`driveShare['create-folder']('Nueva',null)`)).folderId,'folder-id');
  const prompt=new Promise(resolve=>app.once('browser-window-created',(_,w)=>w.webContents.once('did-finish-load',()=>resolve(w))));
  const answer=js(`driveShare['choose-folder']('example.pdf')`);const modal=await prompt;
  assert.equal(await modal.webContents.executeJavaScript(`typeof require + ':' + typeof driveShare`),'undefined:undefined');
  await modal.webContents.executeJavaScript(`document.querySelector('#ok').click()`);assert.equal(await answer,'folder-id');
  const remoteCount=calls.length;
  const before=await js(`driveShare['analysis-progress-item'](s,'q')`);
  await js(`restoreQueueProgress({scope:s,items:[{queueId:'q',fileName:'done.pdf',status:'Completado',uploadedAt:new Date(2026,1,3,7,5).getTime(),processedAt:new Date(2026,1,3,13,9).getTime()},
    {queueId:'e',fileName:'error.pdf',status:'Error'}, {queueId:'c',fileName:'cancel.pdf',status:'Cancelado'},
    {queueId:'p',fileName:'pending.pdf',needsLocal:true}]});
    window.names=()=>Array.from(queueList.querySelectorAll('.file-name'),e=>e.textContent);
    showSection('upload'); hideDoneBtn.click(); renderQueue(); renderQueue();`);
  assert.deepEqual(await js('names()'),['pending.pdf','cancel.pdf','error.pdf']);
  assert.deepEqual(await js(`driveShare['analysis-progress-item'](s,'q')`),before);
  assert.equal(await js(`uploadQueue.size===4 && loadHiddenCompleted(s).has('q') && !loadHiddenCompleted('other').has('q')`),true);
  assert.equal(notices.filter(n=>n.title.includes('Acción')).length,1);
  assert.equal(notices.some(n=>n.title==='Tareas completadas'),false);
  await js(`uploadQueue.get('p').needsLocal=false; uploadQueue.get('p').status='Pendiente de reanudar'; renderQueue();`);
  await js(`driveShare['get-app-version']()`); // IPC barrier
  assert.match(notices.at(-1).body,/reanudar/);
  notices.at(-1).emit('click');
  assert.equal(await js(`document.activeElement===queueResumeAllBtn`),true);
  await js(`uploadQueue.get('p').status='En cola'; renderQueue(); window.choice=showDuplicateProcessedConfirm('test.pdf'); renderQueue(); renderQueue(); void 0`);
  await js(`driveShare['get-app-version']()`);
  assert.equal(notices.filter(n=>n.body.includes('duplicado')).length,1);
  await js('duplicateConfirmYes.click()');assert.equal(await js('choice'),true);
  await js(`uploadQueue.get('p').status='Completado'; renderQueue();`);
  assert.deepEqual(await js('names()'),['pending.pdf','cancel.pdf','error.pdf']);
  await js(`hideDoneBtn.click(); showDoneBtn.click();`);
  await js(`driveShare['get-app-version']()`);
  assert.deepEqual(await js('names()'),['pending.pdf','cancel.pdf','error.pdf','done.pdf']);
  assert.equal(await js(`queueList.querySelector('.queue-item:last-child .queue-dates').textContent`),'Subido: 03/02/2026 07:05 · Procesado: 03/02/2026 13:09');
  assert.equal(notices.filter(n=>n.title==='Tareas completadas').length,1);
  assert.equal(calls.length,remoteCount);
  require('electron-updater').autoUpdater.logger.error(canary,{headers:{Authorization:canary}});
  const logFile=require('electron-log').transports.file.getFile().path;
  const output=fs.readFileSync(logFile,'utf8');assert.ok(output.includes('HTTP request:error'));
  for(const secret of [canary,'mock-session-','mock-refresh','mock-flow'])assert.ok(!output.includes(secret),'secret in Electron file log');
  console.log('PASS isolated flow: login, renew submit/poll, safe logs, upload, cancellation, checkpoint, modal, queue attention and view-only hiding');
}
run().then(()=>{clearTimeout(timer);app.exit(0);}).catch(e=>{console.error(e);app.exit(1);});