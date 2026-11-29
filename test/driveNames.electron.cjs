'use strict';

// Run with the project's Electron binary, not the production main process.
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'driveshare-ui-test-'));
app.setPath('userData', profile);
app.disableHardwareAcceleration();
const folder = { id: 'folder-1', name: `Ventas <b>A&B</b> "norte" 'sur'`, mimeType: 'application/vnd.google-apps.folder' };
const child = { ...folder, id: 'folder-2', name: 'Subcarpeta <em>2026</em>', parents: [folder.id] };
const doc = { id: 'doc-1', name: `Factura <i>1</i> & "2".pdf`, mimeType: 'application/pdf', size: 20 };
const opened = [];
const visited = [];
const handle=ipcMain.handle.bind(ipcMain);
ipcMain.handle=(op,fn)=>handle(op,async(...args)=>({ok:true,value:await fn(...args)}));
let recoveryRequests=0;
ipcMain.handle('recover-pending',(_,scope,requested)=>{
  assert.equal(scope,'recovery-test');assert.deepEqual(requested,['old-a','old-b']);recoveryRequests++;
  return {items:[],ignored:1};
});
ipcMain.handle('analysis-progress-load', () => null);
ipcMain.handle('list-folders', () => [folder, child]);
ipcMain.handle('list-contents', (_, id) => {
  visited.push(id);
  return { folderId: id, files: id === null ? [folder] : id === folder.id ? [child, doc] : [] };
});
ipcMain.handle('search-drive-files', () => ({ files: [{ ...doc, folderPath: folder.name, parentId: folder.id, parentName: folder.name }] }));
ipcMain.handle('open-external', (_, url) => { opened.push(url); });

async function checkUI({ folder, child, doc }) {
  const assert = {equal(a,b){if(a!==b) throw Error(`Expected ${b}, got ${a}`);},deepEqual(a,b){this.equal(JSON.stringify(a),JSON.stringify(b));}};
  for(const k of ['require','process','Buffer','ipcRenderer']) assert.equal(typeof window[k],'undefined');
  for(const k of ['invoke','send','on','accept-native-drop','ocr-document']) assert.equal(typeof driveShare[k],'undefined');
  const one = selector => document.querySelector(selector);
  const summary = () => one('#folder-summary h4');
  function literal(element, expected) {
    assert.equal(element.textContent, expected);
    assert.equal(element.childElementCount, 0, 'A Drive label must not create DOM elements');
  }
  async function waitFor(predicate, label) {
    for (let n = 0; n < 200; n++) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out: ${label}`);
  }

  // The tree is optional in the current layout. Exercise its real render path.
  const tree = document.createElement('div');
  tree.id = 'folder-tree';
  document.body.appendChild(tree);
  await loadFolderTree();
  await loadFolderContents(null, true);
  literal(tree.children[1], `📁 ${folder.name}`);
  tree.children[1].click();
  await waitFor(() => one('.file-tile'), 'open tree folder');
  literal(summary(), folder.name);
  assert.equal(summary().parentElement.hidden, false);
  assert.deepEqual(Array.from(document.querySelectorAll('#folder-summary strong'), e => e.textContent), ['2', '1', '1']);
  literal(one('#breadcrumbs span:last-child'), folder.name);
  const tiles = document.querySelectorAll('.file-tile');
  literal(tiles[0].querySelector('.name'), child.name);
  literal(tiles[1].querySelector('.name'), doc.name);
  tiles[1].querySelector('button').click();
  tiles[0].querySelector('button').click();
  await waitFor(() => one('#breadcrumbs').children.length === 3, 'open child folder');
  literal(summary(), child.name);
  one('#breadcrumbs span').click();
  await waitFor(() => summary().textContent === 'Mi unidad', 'return to root');

  await performSearch('Factura');
  literal(one('.search-result-title'), doc.name);
  literal(one('.search-result-path'), folder.name);
  const actions = document.querySelectorAll('.search-result-actions button');
  actions[0].click();
  actions[1].click();
  await waitFor(() => summary().textContent === folder.name, 'open search parent');
  const pending=['old-a','old-b'].map(queueId=>({queueId,fileName:queueId+'.pdf',needsLocal:true,status:'Subiendo'}));
  restoreQueueProgress({scope:'recovery-test',items:pending});
  const recover=one('#recover-pending');assert.equal(recover.hidden,false);recover.click();
  await waitFor(()=>!recover.disabled,'recover button');
  assert.equal(recover.hidden,false);assert.equal(uploadQueue.size,2);
  assert.equal(one('#status').textContent.includes('2 pendiente(s)'),true);
}

app.whenReady().then(async () => {
  const security=require('../lib/windowSecurity');
  const win = new BrowserWindow({ show: false, webPreferences: security.preferences() });
  security.protect(win);
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_, cb) => cb({ cancel: true }));
  await win.loadFile(path.join(__dirname, '..', 'user.html'));
  await win.webContents.executeJavaScript(`(${checkUI.toString()})(${JSON.stringify({ folder, child, doc })})`);
  assert.deepEqual(visited, [null, folder.id, child.id, null, folder.id]);
  assert.equal(recoveryRequests,1);
  assert.deepEqual(opened, Array(2).fill(`https://drive.google.com/file/d/${doc.id}/view`));
  console.log('PASS: literal Drive names, tree, tiles, counts, breadcrumbs, search and selection by ID');
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });