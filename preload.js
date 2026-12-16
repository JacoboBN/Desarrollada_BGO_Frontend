'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');
if (process.isMainFrame) {
  const api = {};
  // Each closure fixes the operation. No caller-supplied channel or IPC event crosses the bridge.
  const operations = `analysis-progress-item analysis-progress-load analysis-progress-save analyze-files-batch calculate-file-hash check-duplicate-file choose-folder compare-factura-albaranes compare-invoice-database compare-pending-invoices-database compare-selected-invoices-database create-folder delete-drive-file ensure-standard-folders food-categories-list food-order-create food-order-email-send food-order-email-update food-order-status food-product-create food-products-list food-supplier-create food-suppliers-list get-app-version get-billing-config get-database-view get-user-info google-login list-contents list-folders logout move-file notify-tasks-completed open-external open-user-manual search-drive-files select-file select-folder send-deduped-email send-email set-billing-email-same set-invoice-comparison-status share-folder updater-check-now updater-get-status updater-install-now upload-file recover-pending`.split(' ');
  async function invoke(op,...args) {
    const reply=await ipcRenderer.invoke(op,...args);
    if (!reply?.ok) throw Error(reply?.message || 'Operación fallida');
    return reply.value;
  }
  for (const op of operations) api[op] = (...args) => invoke(op,...args);
  // Error properties do not survive contextBridge. For queue operations pass
  // the existing plain-data IPC envelope, never a renderer-supplied channel.
  api.queueOperations = {};
  for (const op of ['upload-file','check-duplicate-file','analyze-files-batch','ensure-standard-folders','list-contents','create-folder','compare-invoice-database','compare-selected-invoices-database','move-file']) {
    api.queueOperations[op] = (...args) => ipcRenderer.invoke(op,...args);
  }
  api['queue-attention'] = (scope,reason) => invoke('queue-attention',scope,reason);
  for (const op of ['queue-event','startup-status','updater-status','queue-attention-open']) api['on-'+op] = callback => {
    const listener = (_,payload) => callback(payload); ipcRenderer.on(op,listener);
    return () => ipcRenderer.removeListener(op,listener);
  };
  api.cancelQueueItem = id => ipcRenderer.send('cancel-queue-item', id);
  const drops = new Set();
  api.onFilesDropped = cb => { drops.add(cb); return () => drops.delete(cb); };
  window.addEventListener('drop',async event => {
    const zone = event.target.closest?.('#upload-drop-zone,#upload-drop-zone-files');
    if (!zone || !event.isTrusted) return;
    event.preventDefault(); const target=zone.id;
    // Expose only tickets and the omission summary, never native paths.
    const paths=Array.from(event.dataTransfer.files,f=>webUtils.getPathForFile(f)).filter(Boolean);
    const selection=await invoke('accept-native-drop',paths);
    for(const cb of drops) cb(target,selection);
  },true);
  contextBridge.exposeInMainWorld('driveShare',api);
}