import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { CONFIG, PATHS } from '../config.js';

PATHS.dbFile = ':memory:';
CONFIG.adminChatId = '';
const {default:db, seedSourcesFromConfig, sourcesForProfile, presetDonors, saveProfileName,
  selectProfile, getSources, toggleSource} = await import('../db.js');
after(() => db.close());

test('owner donors follow the preset active on first import only', () => {
  const handles = ['@irinakesaeva','@lampa.krugi'];
  const owner = '765';
  const other = '766';
  const common = getSources(true).map(s => s.id);
  assert.ok(common.includes('ig_zahaha_mem'));
  assert.ok(!common.includes('ig_lampa_krugi'));
  CONFIG.adminChatId = owner;
  const id = saveProfileName(owner,'Тест',true);
  seedSourcesFromConfig();
  assert.deepEqual(presetDonors(owner).sort(), handles);
  assert.equal(sourcesForProfile(owner).length, common.length+2);
  assert.deepEqual(sourcesForProfile(other).map(s=>s.id), common);
  saveProfileName(owner,'Другой заголовок');
  selectProfile(owner,'');
  seedSourcesFromConfig();
  assert.deepEqual(sourcesForProfile(owner).map(s=>s.id), common);
  assert.deepEqual(presetDonors(owner,id).sort(),handles);
  assert.equal(getSources(true).length,common.length+2);
  toggleSource('ig_lampa_krugi');
  seedSourcesFromConfig();
  assert.deepEqual(presetDonors(owner,id),['@irinakesaeva']);
});
