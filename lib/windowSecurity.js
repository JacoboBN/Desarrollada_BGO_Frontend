const path = require('node:path');
const {pathToFileURL} = require('node:url');
const root=path.resolve(__dirname,'..');
function preferences(preload='preload.js') { return {nodeIntegration:false,contextIsolation:true,sandbox:true,webviewTag:false,preload:path.join(root,preload)}; }
function protect(win) {
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  for(const e of ['will-navigate','will-frame-navigate','will-redirect','will-attach-webview']) win.webContents.on(e,event=>event.preventDefault());
}
function trusted(event,win,page='user.html') {
  return !!win && !win.isDestroyed() && event.sender===win.webContents && event.senderFrame===win.webContents.mainFrame && event.senderFrame.url===pathToFileURL(path.join(root,page)).href;
}
function external(raw,oauth=false) {
  const u=new URL(raw);
  if(u.protocol!=='https:' || u.username || u.password || u.port || (oauth ? !(u.hostname==='accounts.google.com' && /^\/o\/oauth2\/(?:v2\/)?auth$/.test(u.pathname)) : !(u.hostname==='drive.google.com' && /^\/file\/d\/[\w-]+\/view$/.test(u.pathname) && !u.search && !u.hash))) throw Error('URL externa no permitida');
  return u.href;
}
module.exports={preferences,protect,trusted,external};