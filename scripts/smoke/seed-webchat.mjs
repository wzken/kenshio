import { writeFileSync } from 'node:fs';
import { fixtureApiKey, models } from './memory-fixture.mjs';

const uid = (model) => `smoke/${model}`;
const writeConfig = (name, value) => writeFileSync(`/app/data/${name}.json`, JSON.stringify(value), { flag: 'wx' });
writeConfig('endpoints', {
  schemaVersion: 3,
  endpoints: [{ id: 'smoke', protocol: 'openai', baseUrl: 'http://fake-model:8080/v1', apiKey: fixtureApiKey }],
  roles: {
    chat: { primary: uid(models.chat) },
    distill: { primary: uid(models.distill) },
    embed_text: { primary: uid(models.embed) },
  },
  embedProfiles: {},
  overrides: {},
  ignoredUids: [],
});
writeConfig('plugin-configs', {
  'ext-webchat': { config: { allowObserveMemory: true } },
  'memory-system': { config: { distillIntervalMs: 1000 } },
});
