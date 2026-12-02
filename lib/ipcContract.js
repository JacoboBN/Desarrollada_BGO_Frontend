'use strict';
// Main-side allowlist. Operations with document access also validate the grant,
// queue and account inside their handler. Never accept session overrides in payloads.
const id=v=>typeof v==='string' && /^[\w-]{1,200}$/.test(v);
const text=v=>typeof v==='string' && v.length<=4096;
const obj=v=>!!v && typeof v==='object' && !Array.isArray(v);
const maybeId=v=>v==null || id(v);
const list=(f,max)=>v=>Array.isArray(v) && v.length<=max && v.every(f);
const rules=new Map();
const add=(names,...args)=>names.split(' ').forEach(n=>rules.set(n,args));
add('analysis-progress-load ensure-standard-folders food-categories-list food-suppliers-list get-app-version get-billing-config get-user-info list-folders logout notify-tasks-completed open-user-manual select-file select-folder set-billing-email-same updater-check-now updater-get-status updater-install-now');
add('check-duplicate-file compare-factura-albaranes compare-invoice-database compare-pending-invoices-database compare-selected-invoices-database food-order-create food-order-email-send food-order-email-update food-order-status food-product-create food-products-list food-supplier-create send-deduped-email send-email set-invoice-comparison-status',obj);
add('delete-drive-file',id,id); add('list-contents',maybeId); add('choose-folder open-external search-drive-files',text);
add('analysis-progress-item',id,id); add('analysis-progress-save',id,id,obj); add('upload-file',text,id,obj);
add('queue-attention',id,v=>['duplicate','recover','resume','clear'].includes(v));
add('accept-native-drop',list(text,20000));add('recover-pending',id,list(id,20000)); add('calculate-file-hash',text,text,text,id);
add('analyze-files-batch',list(obj,100),v=>['auto','albaran','factura'].includes(v),id);
add('get-database-view',maybeId,v=>Number.isInteger(v) && v>=1 && v<=250);add('create-folder',text,maybeId);
add('share-folder',list(text,1000),maybeId);add('move-file',id,list(id,1000),list(id,1000));
add('google-login',v=>typeof v==='boolean',v=>v===undefined || ['primary','billing'].includes(v));
function validate(channel,args) {
  const r=rules.get(channel);
  if(!r || args.length>r.length || !r.every((check,i)=>check(args[i]))) throw Error('Operación o argumentos IPC no permitidos');
  // Bound structured data and reject keys that could cross authentication or prototype boundaries.
  let budget=100000;
  function walk(v,d) {
    if(--budget<0 || d>24 || (typeof v==='string' && v.length>4*1024*1024)) throw Error('Datos IPC demasiado grandes');
    if(v===null || v===undefined || ['boolean','number','string'].includes(typeof v)) return;
    if(!Array.isArray(v) && Object.getPrototypeOf(v)!==Object.prototype) throw Error('Tipo IPC no permitido');
    for(const [k,x] of Object.entries(v)) {
      if(['__proto__','constructor','prototype','sessionId','refreshToken','accessToken','googleTokens'].includes(k)) throw Error('Campo IPC no permitido');
      walk(x,d+1);
    }
  }
  walk(args,0);
}
module.exports={validate};