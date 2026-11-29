const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const run=require('node:util').promisify(require('node:child_process').execFile);
test('permiso reseleccionado, reserva y job sobreviven a dos procesos Electron con el mismo perfil temporal',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'ds-restart-test-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true,maxRetries:8,retryDelay:200}));
  for(const stage of ['write','read']) {
    const {stdout}=await run(require('electron'),[path.join(__dirname,'restart-worker.cjs'),stage,dir],{timeout:25000});
    assert.ok(stdout.includes(`PASS ${stage}`));
  }
});