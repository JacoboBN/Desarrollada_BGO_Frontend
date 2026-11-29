'use strict';
const FormData = require('form-data');
const fs = require('node:fs');
const path = require('node:path');
const axios = require('axios');

// A fresh stream, boundary and access token on every attempt. An upstream
// Google 401 is NOT evidence that a non-idempotent Drive create never ran.
module.exports = async function submitDocument({url, fields = {}, filePath, mimeType, originalName,
  queueId, getToken, renew, signal, timeout = 180000, retryUncertain = false}) {
  let renewed = false, retries = 0;
  for (;;) {
    signal?.throwIfAborted();
    const token = getToken();
    if (!token) throw new Error('Sesión requerida para subir archivo');
    const form = new FormData();
    for (const [k,v] of Object.entries(fields)) {
      if (k !== 'sessionId' && v !== undefined && v !== null && v !== '') form.append(k,String(v));
    }
    if (queueId) form.append('queueId',String(queueId));
    const input = fs.createReadStream(filePath);
    form.append('file',input,{filename:originalName || path.basename(filePath),contentType:mimeType || undefined});
    try {
      return await axios.post(url,form,{headers:{...form.getHeaders(), Authorization:`Bearer ${token}`},
        maxRedirects:0, signal, timeout, maxBodyLength:Infinity});
    } catch (e) {
      input.destroy();
      if (signal?.aborted) throw e;
      if (!renewed && renew && e.response?.status === 401 && e.response.data?.code === 'UPLOAD_AUTH_REQUIRED') {
        renewed = true;
        await renew(token);
      } else if (retryUncertain && queueId && retries < 2 && (!e.response || e.response.status >= 500)) {
        await new Promise(r=>setTimeout(r,1000 * ++retries));
      } else throw e;
    } finally { input.destroy(); }
  }
};