const {ipcRenderer}=require('electron');
window.addEventListener('DOMContentLoaded',()=>{
  const name=document.getElementById('name'); name.value=`DriveShare - ${new Date().toLocaleString()}`; name.select();
  const finish=value=>ipcRenderer.send('folder-prompt-answer',value);
  document.getElementById('ok').onclick=()=>finish(name.value);
  document.getElementById('cancel').onclick=()=>finish(null);
  window.addEventListener('keydown',e=>{if(e.key==='Enter') finish(name.value); if(e.key==='Escape') finish(null);});
});