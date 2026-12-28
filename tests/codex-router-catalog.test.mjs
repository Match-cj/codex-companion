import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { catalogPathFor, statePathFor, pickCatalogTemplate, syncCatalogWithSeenModels } from '../codex-router-setup.mjs';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cc-router-catalog-'));

function seedState(dir, { enabled = true } = {}) {
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(statePathFor(stateDir), JSON.stringify({ enabled, catalogPath: catalogPathFor(stateDir) }), 'utf8');
  const catalog = {
    generated_at: '2026-12-27T05:12:00.000Z',
    models: [
      { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', base_instructions: 'sol instructions', context_window: 1000000 },
      { slug: 'gpt-6.2-astra', display_name: 'GPT-6.2 Astra', base_instructions: 'astra instructions', context_window: 1048576, comp_hash: '3000' },
      { slug: 'gpt-6-astra', display_name: 'GPT-6 Astra', base_instructions: 'old astra' },
      { slug: 'deepseek-flash', display_name: 'DeepSeek-Flash', base_instructions: 'ds' },
    ],
  };
  fs.writeFileSync(catalogPathFor(stateDir), JSON.stringify(catalog, null, 2), 'utf8');
  return { stateDir, catalogPath: catalogPathFor(stateDir) };
}

test('pickCatalogTemplate: same family and nearest version wins', () => {
  const { stateDir } = seedState(tmpDir());
  const catalog = JSON.parse(fs.readFileSync(catalogPathFor(stateDir), 'utf8'));
  assert.equal(pickCatalogTemplate(catalog.models, 'gpt-6.3-astra').slug, 'gpt-6.2-astra');
  assert.equal(pickCatalogTemplate(catalog.models, 'gpt-6.3-sol').slug, 'gpt-6.2-sol');
});

test('syncCatalogWithSeenModels: fills missing official model from same-family template, idempotent', () => {
  const { stateDir, catalogPath } = seedState(tmpDir());
  const configText = 'model = "gpt-6.2-sol"\n';
  const configPath = path.join(tmpDir(), 'config.toml');
  fs.writeFileSync(configPath, configText, 'utf8');

  const first = syncCatalogWithSeenModels({ stateDir, seenModels: ['gpt-6.3-astra', 'gpt-6.3-astra', 'deepseek-flash'] });
  assert.equal(first.ok, true);
  assert.deepEqual(first.added, [{ slug: 'gpt-6.3-astra', template: 'gpt-6.2-astra' }]);
  const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  const added = catalog.models.find(m => m.slug === 'gpt-6.3-astra');
  assert.ok(added);
  assert.equal(added.base_instructions, 'astra instructions');
  assert.equal(added.display_name, 'gpt-6.3-astra');
  assert.equal('comp_hash' in added, false);
  assert.equal('generated_from_template' in added, false);
  assert.equal(catalog.models.filter(m => m.slug === 'gpt-6.3-astra').length, 1);
  assert.equal(fs.readFileSync(configPath, 'utf8'), configText, 'config.toml must stay untouched');

  const second = syncCatalogWithSeenModels({ stateDir, seenModels: ['gpt-6.3-astra'] });
  assert.deepEqual(second.added, []);
});

test('syncCatalogWithSeenModels: no-op when router disabled or catalog missing', () => {
  const dir = tmpDir();
  const { stateDir } = seedState(dir, { enabled: false });
  assert.equal(syncCatalogWithSeenModels({ stateDir, seenModels: ['gpt-6.3-astra'] }).reason, 'router-disabled');
  const stateDir2 = path.join(tmpDir(), 'empty');
  fs.mkdirSync(stateDir2, { recursive: true });
  fs.writeFileSync(statePathFor(stateDir2), JSON.stringify({ enabled: true }), 'utf8');
  assert.equal(syncCatalogWithSeenModels({ stateDir: stateDir2, seenModels: ['gpt-6.3-astra'] }).reason, 'catalog-missing');
});

test('server wires seenModels into catalog sync during 15s tick', () => {
  const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(server, /syncCatalogWithSeenModels/);
  assert.match(server, /codexRouterInstance\.state\.seenModels/);
  const router = fs.readFileSync(new URL('../codex-router.mjs', import.meta.url), 'utf8');
  assert.match(router, /seenModels\.add\(model\)/);
});
