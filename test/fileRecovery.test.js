const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {createAuthority}=require('../lib/fileAuthority');
const {createQueueAccess}=require('../lib/queueAccess');
const {createAnalysisProgress}=require('../lib/analysisProgress');
const {external,trusted}=require('../lib/windowSecurity');
const sha=x=>crypto.createHash('sha256').update(x).digest('hex');
async function fixture(t) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'drive-recovery-test-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const data=new Map(),store={get:(k,d)=>structuredClone(data.has(k)?data.get(k):d),set:(k,v)=>data.set(k,structuredClone(v)),delete:k=>data.delete(k)};
  const progress=createAnalysisProgress(store),s='account', authority=createAuthority(store);
  const access=(a=authority,lookup=async()=>null)=>createQueueAccess({authority:a,progress,assertScope:x=>assert.equal(x,s),lookup});
  const file=async(name,text)=>{const p=path.join(dir,name);await fs.writeFile(p,text);return p;};
  const add=(id,h,extra={})=>progress.save(s,id,{filePath:'not-permission.pdf',fileName:id+'.pdf',fileSha256:h,status:'En cola',...extra});
  return {s,access,authority,progress,store,file,add};
}
test('un solo diálogo múltiple: parcial, archivos extra y reserva previa sin modificar otros trabajos',async t=>{
  const {s,access,progress,file,add,authority}=await fixture(t);
  const ref={driveId:'reserved',queueId:'a',targetFolderId:'dest',fileSha256:sha('A')};
  add('a',sha('A'),{uploadRef:ref}); add('b',sha('B')); const c=add('c',sha('C'));
  const paths=await Promise.all([file('otro nombre.pdf','A'),file('b.pdf','B'),file('extra.pdf','no')]); let calls=0;
  const r=await access().recover(s,async()=>{calls++;return paths;},['a','b','c']);
  assert.equal(calls,1);assert.deepEqual(r.items.map(x=>x.queueId).sort(),['a','b']);assert.equal(r.ignored,1);
  assert.deepEqual(progress.get(s,'a').uploadRef,ref);assert.deepEqual(progress.get(s,'c'),c);assert.equal(authority.get(s,'c'),null);
  assert.equal(progress.list(s).length,3);
});
test('hashes duplicados, selecciones duplicadas y falta de huella no se emparejan por nombre',async t=>{
  const {s,access,file,add}=await fixture(t); add('a',sha('A'));add('b',sha('A'));add('c',sha('C'));add('d',null);
  const paths=await Promise.all([file('a.pdf','A'),file('c.pdf','C'),file('copy.pdf','C'),file('d.pdf','D')]);
  assert.deepEqual(await access().recover(s,async()=>paths,['a','b','c','d']),{items:[],ignored:4});
  assert.deepEqual(await access().recover(s,async()=>[paths[0]],['a']),{items:[],ignored:1});
});
test('reinicio: autorización individual por cuenta y trabajo, snapshot del contenido y rechazo de cambios',async t=>{
  const {s,store,file,authority,access,progress}=await fixture(t);const p=await file('factura.pdf','original');
  const {tickets:[ticket]}=await authority.issue(s,[p]);const q=access();assert.throws(()=>q.save(s,'bad',{filePath:p}));
  q.save(s,'ok',{filePath:ticket});assert.throws(()=>q.save(s,'replay',{filePath:ticket}));
  const restarted=createAuthority(store);assert.throws(()=>restarted.grant('other','ok',ticket));
  const noDialog=()=>assert.fail('No abrir selector');assert.deepEqual(await access(restarted).recover(s,noDialog,['ok']).then(x=>x.items.map(i=>i.queueId)),['ok']);
  assert.equal(await restarted.snapshot(s,'ok',ticket,p=>fs.readFile(p,'utf8')),'original');
  await fs.writeFile(p,'changed');await assert.rejects(restarted.snapshot(s,'ok',ticket,noDialog));
  assert.equal((await access(restarted).view(s,progress.get(s,'ok'))).needsLocal,true);
});
test('Drive confirmado, respuesta perdida, job y resultado: no piden original; un fallo de red no demuestra ausencia',async t=>{
  const {s,access,add}=await fixture(t);const lookup=async(_,ref)=>{if(ref.driveId==='unknown') throw Error('offline');return {id:ref.driveId};};
  const q=access(undefined,lookup);
  for(const row of [add('job',null,{jobId:'j'}),add('result',null,{analysisResult:{success:true}}),add('old',null,{preparedItem:{uploadedFileId:'d'}}),add('amb',null,{uploadRef:{driveId:'confirmed'}})]){
    const v=await q.view(s,row);assert.ok(v.preparedItem);assert.equal(v.needsLocal,false);
  }
  assert.equal((await q.view(s,add('offline',null,{uploadRef:{driveId:'unknown'}}))).retryRemote,true);
  await q.recover(s,()=>assert.fail('diálogo inesperado'),['job','result','old','amb','offline']);
});
test('política de navegación, origen IPC y URLs distintas para Drive y OAuth',()=>{
  assert.equal(external('https://drive.google.com/file/d/abc/view'),'https://drive.google.com/file/d/abc/view');assert.ok(external('https://accounts.google.com/o/oauth2/v2/auth?state=test',true));
  for(const url of ['file:///document','https://drive.google.com.ejemplo.test/file/d/1/view','https://user@drive.google.com/file/d/x/view','https://accounts.google.com/']) assert.throws(()=>external(url));
  assert.throws(()=>external('https://drive.google.com/file/d/x/view',true));
  const frame={url:require('node:url').pathToFileURL(path.resolve(__dirname,'../user.html')).href};const wc={mainFrame:frame};const win={isDestroyed:()=>false,webContents:wc};
  assert.ok(trusted({sender:wc,senderFrame:frame},win));assert.equal(trusted({sender:wc,senderFrame:{...frame}},win),false);frame.url='about:blank';assert.equal(trusted({sender:wc,senderFrame:frame},win),false);
});