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
});