'use strict';
// Only invoked by restart.test.js, with a newly created temporary profile.
const {app}=require('electron');
const assert=require('node:assert/strict'),path=require('node:path'),fs=require('node:fs/promises');
const {createAuthority}=require('../lib/fileAuthority');
const {createAnalysisProgress}=require('../lib/analysisProgress');
const {createQueueAccess}=require('../lib/queueAccess');
const [mode,dir]=process.argv.slice(-2);
app.setPath('userData',dir);
app.whenReady().then(async()=>{
  const Store=require('electron-store');
  const authority=createAuthority(new Store({name:'document-read-grants'}));
  const progress=createAnalysisProgress(new Store({name:'analysis-progress'}));
  const scope='org-test',id='old-id',old=()=>progress.get(scope,id);
  const q=createQueueAccess({authority,progress,assertScope:s=>assert.equal(s,scope),lookup:async()=>null});
  if(mode==='write') {
    const p=path.join(dir,'renamed.pdf');await fs.writeFile(p,'document');
    const ref={driveId:'existing-drive-id',queueId:id,targetFolderId:'folder',fileSha256:require('node:crypto').createHash('sha256').update('document').digest('hex')};
    progress.save(scope,id,{fileName:'before.pdf',filePath:'untrusted',status:'Subiendo',uploadRef:ref});
    const result=await q.recover(scope,async()=>[p],[id]);assert.equal(result.items.length,1);
    progress.save(scope,'job',{jobId:'existing-job',status:'Analizando'});
  } else {
    assert.equal(mode,'read');const result=await q.recover(scope,()=>assert.fail('El reinicio no debe abrir un diálogo'),[id,'job']);
    assert.deepEqual(result.items.map(i=>i.queueId).sort(),['job',id].sort());
    const row=result.items.find(i=>i.queueId===id);assert.equal(row.uploadRef.driveId,'existing-drive-id');
    assert.equal(old().status,'Subiendo');assert.equal(progress.get(scope,'job').jobId,'existing-job');
    assert.equal(await authority.snapshot(scope,id,row.filePath,p=>fs.readFile(p,'utf8')),'document');
  }
  console.log(`PASS ${mode}`);app.exit(0);
}).catch(e=>{console.error(e);app.exit(1);});