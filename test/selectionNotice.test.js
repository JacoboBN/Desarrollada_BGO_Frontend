const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const {createAuthority} = require('../lib/fileAuthority');

test('selección anidada: solo se autorizan los admitidos y el resumen no expone rutas', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'selection-'));
  t.after(() => fs.rm(root, {recursive:true, force:true}));
  const child = path.join(root, 'a', 'b');
  await fs.mkdir(child, {recursive:true});
  const pdf = path.join(child, 'ok.PDF'), zip = path.join(child, 'datos.ZIP');
  await Promise.all([pdf, zip, ...Array.from({length:6}, (_, i) => path.join(root, `${i}.docx`))].map(p => fs.writeFile(p, 'test')));
  const authority = createAuthority({});
  const mixed = await authority.issue('scope', [root, pdf], true);
  assert.equal(mixed.tickets.length, 1);
  assert.equal(path.basename(mixed.tickets[0]), 'ok.PDF');
  assert.equal(mixed.omitted.count, 7);
  assert.equal(mixed.omitted.names.length, 5);
  assert.ok(mixed.omitted.names.every(n => n === path.basename(n)));
  assert.ok(mixed.omitted.hasZip);
  assert.deepEqual(await authority.issue('scope', [zip]), {tickets:[], omitted:{count:1,names:['datos.ZIP'],hasZip:true}});
  assert.deepEqual((await authority.issue('scope', [pdf])).omitted, {count:0,names:[],hasZip:false});
});

test('un aviso por selección, sin bloquear la cola ni abrir otro selector', async () => {
  const source = await fs.readFile(path.join(__dirname, '../user.js'), 'utf8');
  const start = source.indexOf('function renderSelectionNotice(');
  const notice = {}, text = {}, processed = [];
  const elements = {'selection-notice':notice, 'selection-notice-text':text, 'selection-notice-close':{addEventListener(){}}};
  const omitted = {count:1, names:['archivo.ZIP'], hasZip:true};
  const mixed = {tickets:['ticket.pdf'], omitted};
  const context = vm.createContext({document:{getElementById:id => elements[id]}, api:{'select-folder':async () => mixed},
    queueUploadsAsWaiting:(_, tickets) => tickets, enqueueUploadFlow:task => task(), progressWriteTail:Promise.resolve(),
    uploadFilesToFolder:async (_, tickets) => processed.push(...tickets)});
  vm.runInContext(source.slice(start, source.indexOf('\nif (fileUpload)', start)), context);
  await context.scheduleUploadFlow('Documentos', null, 'folder');
  assert.deepEqual(processed, ['ticket.pdf']);
  assert.equal(notice.hidden,false);
  assert.match(text.textContent,/1 archivo en cola.*archivo\.ZIP.*descomprímelo/);
  await context.scheduleUploadFlow('Documentos', {tickets:[], omitted});
  assert.match(text.textContent,/No se añadió ningún archivo.*archivo\.ZIP/);
  assert.deepEqual(processed, ['ticket.pdf']);
  await context.scheduleUploadFlow('Documentos', {tickets:['otro.pdf'], omitted:{count:0}});
  assert.deepEqual(processed, ['ticket.pdf','otro.pdf']);
  assert.equal(notice.hidden,true);
  assert.equal(text.textContent,'');
  await context.scheduleUploadFlow('Documentos', {tickets:[], omitted:{count:0,unavailable:1}});
  assert.equal(notice.hidden,false);
  assert.match(text.textContent,/No se pudo acceder.*permisos/);
  assert.doesNotMatch(text.textContent,/extensión/);
  await context.scheduleUploadFlow('Documentos', {tickets:[], omitted:{...omitted,unavailable:2}});
  assert.match(text.textContent,/acceder.*extensión.*archivo.ZIP/);
});

test('Windows: la unidad solo puede traducir su raíz y se conserva la UNC verificada', {skip:process.platform!=='win32'}, async t=>{
  const root='\\\\server\\share\\base', pdf='Y:\\doc admin\\ok.pdf', target=root+pdf.slice(2);
  const routes=new Map([['Y:\\',root],[pdf,target],[target,target]]);
  const files=new Map();
  const a=createAuthority(files);
  const opened=[];
  t.mock.method(fs,'realpath',async p=>{
    if (!routes.has(p)) throw Object.assign(Error('offline'),{code:'ENOENT'});
    return routes.get(p);
  });
  t.mock.method(fs,'lstat',async p=>({
    isFile:()=>p!=='Y:\\' && p!==root+'\\doc admin',
    isDirectory:()=>p==='Y:\\'||p===root+'\\doc admin',
    isSymbolicLink:()=>p==='Y:\\link.pdf'
  }));
  t.mock.method(fs,'readdir',async p=>p===root?['doc admin']:['ok.pdf']);
  t.mock.method(fs,'open',async p=>{
    opened.push(p);
    return {stat:async()=>({isFile:()=>true,size:3}),createReadStream:()=>[Buffer.from('abc')],close:async()=>{}};
  });
  routes.set(root+'\\doc admin',root+'\\doc admin');
  for (const [p,folders] of [[pdf,false],[pdf,true],['Y:\\',true]]) {
    const result=await a.issue('s',[p],folders);
    assert.equal(result.tickets.length,1);
    assert.equal(a.bind('s','q'+opened.length,result.tickets[0]).path,target);
  }
  assert.deepEqual(opened,[target,target,target]);
  for(const other of ['\\\\other\\share\\base\\ok.pdf',root+'2\\doc admin\\ok.pdf',root+'\\redirect\\ok.pdf','C:\\ok.pdf']){
    routes.set(pdf,other);
    const r=await a.issue('s',[pdf]);
    assert.equal(r.tickets.length,0);
    assert.equal(r.omitted.unavailable,1);
  }
  routes.set(pdf,target);
  assert.equal(await a.available({path:pdf}),false);
  assert.equal(opened.length,3);
  routes.delete('Y:\\');
  const denied=await a.issue('s',[pdf,'Y:\\link.pdf']);
  assert.equal(denied.omitted.unavailable,2);
  assert.equal(opened.length,3);
});

test('los fallos de acceso y lectura no son extensiones y no ocultan un cambio de sesión',async t=>{
  const p=path.resolve('privado.pdf');
  const a=createAuthority({});
  t.mock.method(fs,'lstat',async()=>({isSymbolicLink:()=>false,isFile:()=>true}));
  t.mock.method(fs,'realpath',async file=>file);
  const open=t.mock.method(fs,'open',async()=>{throw Object.assign(Error(p),{code:'EACCES'});});
  const r=await a.issue('s',[p]);
  assert.deepEqual(r,{tickets:[],omitted:{count:0,names:[],hasZip:false,unavailable:1}});
  open.mock.mockImplementation(async()=>({stat:async()=>({isFile:()=>true,size:1}),createReadStream:()=>[Buffer.from('x')],close:async()=>{}}));
  await assert.rejects(a.issue('s',[p],false,()=>{throw Error('sesión');}),/sesión/);
});
