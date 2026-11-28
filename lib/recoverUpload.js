'use strict';

// The reserved ID is written synchronously to the existing scoped store BEFORE
// any bytes leave Electron. A lost reservation reply cannot create a file.
async function recoverUpload({ saved, meta, reserve, lookup, send, save }) {
  let ref = saved.uploadRef;
  if (!ref) {
    ref = { ...meta, driveId: await reserve() };
    if (!ref.driveId) throw new Error('El backend no devolvió un ID de Drive');
    save({ uploadRef: ref, status: 'Subiendo' });
  }
  if (ref.fileSha256 !== meta.fileSha256 || ref.targetFolderId !== meta.targetFolderId || ref.queueId !== meta.queueId) throw new Error('La selección no coincide con la reserva guardada');
  let file = await lookup(ref);
  if (!file) {
    try { file = await send(ref); }
    catch (cause) {
      // A timeout is not evidence of absence. Never allocate a replacement ID.
      file = await lookup(ref);
      if (!file) throw cause;
    }
  }
  if (file?.id !== ref.driveId) throw new Error('Confirmación de Drive no verificable');
  const preparedItem = { ...meta, uploadedFileId: ref.driveId, reservedDrive: true, uploadResult: { success: true, file } };
  save({ preparedItem, status: 'Drive confirmado' });
  return preparedItem.uploadResult;
}
module.exports = { recoverUpload };