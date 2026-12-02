'use strict';
// Only this step writes releases. The build never receives the release token.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const yaml = require('js-yaml');
const pkg = require('../package.json');
const tag = `v${pkg.version}`, exe = `DriveShare-Setup-${pkg.version}.exe`;
const names = [exe, `${exe}.blockmap`, 'latest.yml'];
const provider = pkg.build.publish[0];
const repo = `${provider.owner}/${provider.repo}`;
const api = `https://api.github.com/repos/${repo}`;
const marker = `DriveShare Windows ${tag} (${process.env.GITHUB_SHA})`;
const headers = {Authorization: `Bearer ${process.env.GH_TOKEN}`, Accept: 'application/vnd.github+json'};

async function request(url, options = {}) {
  const res = await fetch(url, options);
  if (!res.ok) throw Error(`${options.method || 'GET'} ${new URL(url).pathname}: HTTP ${res.status}`);
  return res;
}
async function json(endpoint, method = 'GET', data) {
  return (await request(api + endpoint, {method, headers: {...headers, 'Content-Type':'application/json'},
    body: data && JSON.stringify(data)})).json();
}
async function digest(stream) {
  const hash = createHash('sha512'); let size = 0;
  for await (const chunk of stream) { hash.update(chunk); size += chunk.length; }
  assert.ok(size > 0, 'Empty asset');
  return {sha512: hash.digest('base64'), size};
}
function manifest(text, installer) {
  const m = yaml.load(text);
  assert.equal(m.version, pkg.version); assert.equal(m.path, exe); assert.equal(m.files.length, 1);
  assert.equal(m.files[0].url, exe); assert.equal(m.files[0].size, installer.size);
  assert.equal(m.sha512, installer.sha512); assert.equal(m.files[0].sha512, installer.sha512);
}
async function verifyPublic() {
  const base = `https://github.com/${repo}/releases/download/${tag}/`;
  // No token on either GET. Allow a short interval for a newly published release to propagate.
  for (let i = 0; ; i++) {
    try {
      const meta = await request(base + 'latest.yml'); assert.equal(meta.status, 200);
      const text = await meta.text();
      const file = await request(base + exe); assert.equal(file.status, 200);
      const installer = await digest(file.body); manifest(text, installer);
      console.log(`Public latest.yml: HTTP 200; ${exe}: ${installer.size} bytes, SHA-512 ${installer.sha512}`);
      return;
    } catch (error) { if (i >= 3) throw error; await new Promise(resolve => setTimeout(resolve, 5000)); }
  }
}
async function run() {
  assert.equal(process.env.GITHUB_REPOSITORY, repo); assert.equal(process.env.GITHUB_REF, `refs/tags/${tag}`);
  assert.ok(process.env.GH_TOKEN && /^[a-f0-9]{40}$/.test(process.env.GITHUB_SHA));
  const matches = [];
  for (let page = 1; ; page++) {
    const releases = await json(`/releases?per_page=100&page=${page}`);
    matches.push(...releases.filter(r => r.tag_name === tag));
    if (releases.length < 100) break;
  }
  assert.ok(matches.length <= 1, `Duplicate release for ${tag}; stopping without changes`);
  let release = matches[0];
  if (release && !release.draft) {
    assert.deepEqual(release.assets.map(a => a.name).sort(), [...names].sort());
    return verifyPublic(); // Never overwrite an already public release.
  }
  const local = Object.fromEntries(await Promise.all(names.map(async n => [n, await digest(fs.createReadStream(path.join('dist', n)))])));
  manifest(fs.readFileSync('dist/latest.yml', 'utf8'), local[exe]);
  if (release) assert.equal(release.body, marker, 'Refusing to overwrite an unrelated draft');
  else release = await json('/releases', 'POST', {tag_name:tag, name:tag, body:marker, draft:true});
  assert.equal(release.draft, true); assert.equal(release.tag_name, tag);
  const endpoint = `/releases/${release.id}`;
  assert.ok(release.assets.every(a => names.includes(a.name)), 'Unexpected assets in draft');
  for (const name of names) {
    const old = release.assets.find(a => a.name === name);
    if (old) { // A retry can rebuild different bytes; only replace files in our own draft.
      assert.equal((await json(endpoint)).draft, true);
      await request(`${api}/releases/assets/${old.id}`, {method:'DELETE', headers});
    }
    const upload = new URL(release.upload_url.split('{')[0]);
    assert.equal(upload.origin, 'https://uploads.github.com'); upload.searchParams.set('name', name);
    await request(upload, {method:'POST', headers:{...headers, 'Content-Type':'application/octet-stream',
      'Content-Length':String(local[name].size)}, body:fs.createReadStream(path.join('dist', name)), duplex:'half'});
  }
  const staged = await json(endpoint); assert.equal(staged.draft, true);
  assert.deepEqual(staged.assets.map(a => a.name).sort(), [...names].sort());
  for (const asset of staged.assets) {
    assert.equal(asset.state, 'uploaded');
    const res = await request(`${api}/releases/assets/${asset.id}`, {headers:{...headers, Accept:'application/octet-stream'}});
    assert.deepEqual(await digest(res.body), local[asset.name], `Draft integrity: ${asset.name}`);
  }
  await json(endpoint, 'PATCH', {draft:false, make_latest:'true'});
  await verifyPublic();
}
run().catch(error => { console.error(error.message); process.exitCode = 1; });