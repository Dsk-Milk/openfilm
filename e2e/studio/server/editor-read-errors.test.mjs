import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pluginsDir } from '../../../packages/openfilm/src/plugins-dir.mjs';
import { startStudio } from '../../../packages/openfilm/studio/server/server.mjs';

const scratch = mkdtempSync(join(tmpdir(), 'of-editor-'));
const editorDir = join(scratch, 'editor');
let studio;
before(async () => {
  process.env.OPENFILM_HOME = join(scratch, 'home');
  process.env.OPENFILM_LIBRARY = join(scratch, 'library');
  mkdirSync(join(editorDir, 'assets'), { recursive: true });
  writeFileSync(join(editorDir, 'index.html'), '<title>Studio</title>');
  writeFileSync(join(editorDir, 'assets', 'editor.js'), 'start()');
  studio = await startStudio({ port: 0, openBrowser: () => {}, editorDir });
});
after(async () => {
  await studio?.close();
  rmSync(scratch, { recursive: true, force: true });
});

/* The file is present and stat succeeds, but the OS refuses the read. */
function refuseRead(t, file) {
  const read = readFileSync;
  t.mock.method(fs, 'readFileSync', (path, ...args) => {
    if (path === file) throw Object.assign(new Error(`EPERM: operation not permitted, open '${file}'`), { code: 'EPERM' });
    return read(path, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}

for (const [path, file, type, cache, body] of [
  ['/', 'index.html', 'text/html', 'no-store', '<title>Studio</title>'],
  ['/assets/editor.js', 'assets/editor.js', 'text/javascript', 'public, max-age=31536000, immutable', 'start()'],
]) {
  test(`Studio reports a failed read of ${file} without sending an empty success`, async (t) => {
    const url = studio.origin + path;
    const ok = await fetch(url);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-type'), `${type}; charset=utf-8`);
    assert.equal(ok.headers.get('cache-control'), cache);
    assert.equal(await ok.text(), body);

    refuseRead(t, join(editorDir, file));
    const failed = await fetch(url);
    const message = await failed.text();
    assert.equal(failed.status, 500, `${failed.status} with ${message.length} characters`);
    assert.equal(failed.headers.get('cache-control'), 'no-store');
    assert.match(message, /EPERM/);
    assert.ok(!message.includes(scratch));
  });
}

test('a plugin whose package cannot be read reports the reason without hiding other editors', async (t) => {
  const list = async () => {
    const res = await fetch(`${studio.origin}/api/plugins`, { headers: { 'x-studio-key': studio.key } });
    assert.equal(res.status, 200);
    return (await res.json()).plugins;
  };
  const cut = (plugins) => plugins.find((p) => p.id === 'cut');
  const before = await list();
  assert.ok(cut(before).element);
  assert.equal(cut(before).elementError, undefined);
  refuseRead(t, join(pluginsDir(), 'cut', 'package.json'));
  const plugins = await list();
  assert.ok(plugins.find((p) => p.id === 'canvas').element);
  assert.equal(cut(plugins).element, undefined);
  assert.match(cut(plugins).elementError, /EPERM/);
  assert.match(cut(plugins).elementError, /cut\/package\.json/);
  assert.ok(!cut(plugins).elementError.includes(pluginsDir()));
});
