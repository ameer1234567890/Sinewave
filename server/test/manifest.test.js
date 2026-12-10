// The manifest tells screens which app version the server runs, so they can reload after an update.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sinewave-test-'));
const { migrate } = await import('../src/db.js');
const { buildManifest } = await import('../src/manifest.js');
const { VERSION } = await import('../src/version.js');
migrate();

test('the manifest carries the server version', async () => {
  const manifest = await buildManifest({ id: 's1', name: 'Lobby', playlist_id: null });
  assert.equal(manifest.appVersion, VERSION);
  assert.match(manifest.version, /^[0-9a-f]{16}$/);
});
