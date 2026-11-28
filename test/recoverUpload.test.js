'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { recoverUpload } = require('../lib/recoverUpload');
const { createAnalysisProgress } = require('../lib/analysisProgress');

function fixture() {
  let disk = '{}', reserves = 0, sends = 0;
  const files = new Map();
  const store = () => createAnalysisProgress({ get:(k,d)=>JSON.parse(disk)[k] || d, set:(k,v)=>{ disk=JSON.stringify({...JSON.parse(disk),[k]:v}); } });
  const run = (id, overrides={}) => recoverUpload({saved:store().get('org',id), meta:{queueId:id,fileSha256:id,targetFolderId:'folder'},
    save:patch=>store().save('org',id,patch), reserve:async()=>`file-${++reserves}`,lookup:async ref=>files.get(ref.driveId),
    send:async ref=>{ sends++; const file={id:ref.driveId};files.set(file.id,file);return file; }, ...overrides });
  return {store,run,files,counts:()=>[reserves,sends]};
}
test('acuse perdido tras create: reinicio recupera por ID, incluso sin archivo local',async()=>{
  const f=fixture();f.store().save('org','one',{status:'En cola'});
  let lookups=0;
  await assert.rejects(f.run('one',{lookup:async()=>{if(++lookups>1)throw new Error('offline');return null;},send:async ref=>{
    assert.equal(f.store().get('org','one').uploadRef.driveId,ref.driveId);
    f.files.set(ref.driveId,{id:ref.driveId});throw new Error('ECONNRESET');
  }}),/offline/);
  assert.equal(f.store().get('org','one').preparedItem,undefined);
  await f.run('one');assert.deepEqual(f.counts(),[1,0]);assert.equal(f.files.size,1);
  assert.equal(f.store().get('org','one').status,'Drive confirmado');
});
test('fallo de guardado antes del envío o identidad distinta nunca sube bytes',async()=>{
  const f=fixture();f.store().save('org','one',{status:'En cola'});
  await assert.rejects(f.run('one',{save:()=>{throw new Error('disco');}}),/disco/);
  await f.run('one');await assert.rejects(f.run('one',{meta:{queueId:'one',fileSha256:'different'}}),/no coincide/);
  assert.equal(f.files.size,1);assert.deepEqual(f.counts(),[2,1]);
});
test('100 selecciones, respuestas perdidas, restauración y ningún falso completado',async()=>{
  const f=fixture(),ids=Array.from({length:100},(_,i)=>String(i));
  for(const id of ids)f.store().save('org',id,{status:'En cola',filePath:`${id}.pdf`});
  for(const id of ids){
    if(Number(id)%10===0) await assert.rejects(f.run(id,{send:async ref=>{f.files.set(ref.driveId,{id:ref.driveId});throw new Error('corte');},lookup:async()=>null}),/corte/);
    else await f.run(id);
  }
  assert.equal(f.store().list('org').length,100);
  for(const item of f.store().list('org')) if(!item.preparedItem)await f.run(item.queueId);
  assert.equal(f.files.size,100);assert.deepEqual(f.counts(),[100,90]);
  assert.ok(f.store().list('org').every(x=>x.preparedItem.uploadedFileId===x.uploadRef.driveId && x.status==='Drive confirmado'));
});