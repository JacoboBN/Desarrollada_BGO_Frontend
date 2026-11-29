'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),http=require('node:http');
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os'),{once}=require('node:events');
const submit=require('../lib/submitDocument');
async function fixture(t,handle){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'ds-client-upload-')),filePath=path.join(dir,'file.txt');await fs.writeFile(filePath,'contenido completo');
  const attempts=[];const server=http.createServer(async(req,res)=>{const parts=[];for await(const c of req)parts.push(c);
    attempts.push({auth:req.headers.authorization,body:Buffer.concat(parts).toString()});handle(req,res,attempts.length);});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));await fs.rm(dir,{recursive:true,force:true});});
  return {attempts,opts:{url:`http://127.0.0.1:${server.address().port}`,filePath,fields:{sessionId:'never-send'},queueId:'stable'}};
}
test('reintentos tras 401 y acuse perdido reconstruyen el cuerpo y releen el token',async t=>{
  let token='expired',renewals=0;
  const f=await fixture(t,(req,res,n)=>{if(n===1){res.writeHead(401,{'Content-Type':'application/json'});res.end('{"code":"UPLOAD_AUTH_REQUIRED"}');}
    else if(n===2){token='latest';req.socket.destroy();}else res.end('{"job_id":"same"}');});
  const r=await submit({...f.opts,getToken:()=>token,retryUncertain:true,renew:async old=>{assert.equal(old,'expired');renewals++;token='renewed';}});
  assert.equal(r.data.job_id,'same');assert.equal(renewals,1);assert.deepEqual(f.attempts.map(a=>a.auth),['Bearer expired','Bearer renewed','Bearer latest']);
  for(const {body} of f.attempts){assert.ok(!body.includes('sessionId'));assert.match(body,/name="queueId"\r\n\r\nstable/);assert.match(body,/contenido completo/);}
});
test('Drive sin reserva no repite una creación de resultado incierto',async t=>{
  const f=await fixture(t,req=>req.socket.destroy());await assert.rejects(submit({...f.opts,queueId:null,getToken:()=>'valid'}));assert.equal(f.attempts.length,1);
});