'use strict';
const path=require('node:path');
const {checkpoint,terminal,validId}=require('./fileAuthority');
function createQueueAccess({progress,authority,assertScope,lookup}) {
  async function view(s,row) {
    assertScope(s); if(!row) return null;
    const id=row.queueId; const g=authority.get(s,id);
    const fileName=path.basename(row.fileName || row.filePath || 'documento');
    const filePath=g?.ticket || `remote/${id}/${fileName}`;
    let prepared=row.preparedItem; let retryRemote=false;
    if(!terminal.has(row.status) && !checkpoint(row) && row.uploadRef?.driveId) {
      try {
        const ref=row.uploadRef, file=await lookup(s,ref); assertScope(s);
        if(file?.id===ref.driveId) {
          prepared={...ref,filePath,uploadedFileId:file.id,reservedDrive:true,uploadResult:{success:true,file}};
          row=progress.save(s,id,{preparedItem:prepared});
        }
      } catch (e) {
        assertScope(s);
        if (e.recoverable === false) row=progress.save(s,id,{status:'Error',error:e.message});
        else retryRemote=true; // Unknown is not absence.
      }
    }
    if(!prepared && (row.jobId || row.analysisResult?.success)) prepared={...row.uploadRef,fileName,queueId:id,uploadedFileId:row.uploadRef?.driveId};
    const needsLocal=!terminal.has(row.status) && !prepared && !retryRemote && !(g && await authority.available(g));
    assertScope(s);
    return {queueId:id,fileName,filePath,parentFolderName:row.parentFolderName,status:row.status,error:row.error,
      uploadedAt:row.uploadedAt,processedAt:row.processedAt,
      needsLocal,retryRemote,uploadRef:row.uploadRef && {...row.uploadRef,filePath},preparedItem:prepared && {...prepared,filePath,queueId:id,fileName}};
  }
  async function recover(s,choose,requested) {
    const pending=[],items=[],wanted=new Set(requested);
    for(const row of progress.list(s)) {
      if(terminal.has(row.status) || !wanted.has(row.queueId)) continue;
      const state=await view(s,row);
      if(state.needsLocal) pending.push(row);
      else if(!state.retryRemote && !terminal.has(state.status)) items.push(state);
    }
    if(!pending.length) return {items,ignored:0};
    const paths=await choose(); assertScope(s);
    const versions=new Map(pending.map(row=>[row.queueId,row.updatedAt]));
    // A partial request must never turn a duplicate digest into a unique one.
    const {matched,ignored}=await authority.recover(s,progress.list(s),paths,row=>{
      assertScope(s); const current=progress.get(s,row.queueId);
      return versions.has(row.queueId) && current && !terminal.has(current.status) && !checkpoint(current) && current.updatedAt===versions.get(row.queueId);
    });
    for(const id of matched) items.push(await view(s,progress.get(s,id)));
    return {items,ignored};
  }
  function save(s,id,patch) {
    assertScope(s); if(!validId(id) || !patch || typeof patch!=='object') throw Error('Entrada inválida');
    const old=progress.get(s,id);
    if(patch.filePath) {
      if(old) throw Error('La entrada ya existe');
      const g=authority.bind(s,id,patch.filePath);
      progress.save(s,id,{filePath:g.ticket,fileSha256:g.hash,fileName:path.basename(g.path),parentFolderName:patch.parentFolderName==='Facturas'?'Facturas':'Albaranes',status:'En cola'});
    } else {
      if(!old) return; // startup notifications have no persisted local-file entry
      if(typeof patch.status!=='string' || patch.status.length>100) throw Error('Estado inválido');
      const saved=progress.save(s,id,{status:patch.status,error:typeof patch.error==='string'?patch.error.slice(0,4000):null});
      if(terminal.has(patch.status)) authority.revoke(s,id);
      return {uploadedAt:saved.uploadedAt,processedAt:saved.processedAt};
    }
  }
  return {view,recover,save};
}
module.exports={createQueueAccess};