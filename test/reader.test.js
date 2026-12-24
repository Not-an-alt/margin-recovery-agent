'use strict';
// Runs the Claude reading path against a stand-in for the Claude API. It checks the request and the handling of answers, not reading accuracy.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
let api, seen, answer;
before(async () => {
  api = http.createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => { seen = JSON.parse(b); res.setHeader('Content-Type', 'application/json'); res.statusCode = answer.status || 200; res.end(JSON.stringify(answer.body)); }); });
  await new Promise(ok => api.listen(0, '127.0.0.1', ok));
  process.env.ANTHROPIC_API_KEY = 'test'; process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${api.address().port}`;
});
after(() => api.close());
const reply = (out, stop_reason = 'end_turn') => ({ body: { id: 'm', type: 'message', role: 'assistant', model: 'x', content: out ? [{ type: 'text', text: JSON.stringify(out) }] : [], stop_reason, usage: { input_tokens: 1, output_tokens: 1 } } });
const line = { raw: 'Murgi b/less', qty: 10, rate: 290, amount: 2900, unit: 'kg', item: 'chicken', per: 1, sure: 'high', note: '' };

test('a photo is sent with the fixed output format and the lines come back', async () => {
  const R = require('../reader'); answer = reply({ supplier: 'Shree Poultry Traders', no: '12', date: '2026-12-24', lines: [line] });
  const out = await R.claude({ image: 'aGk=', media_type: 'image/jpeg' });
  assert.deepEqual(out.lines[0], line); assert.equal(seen.model, 'claude-opus-5-6'); assert.equal(seen.messages[0].content[0].type, 'image'); assert.equal(seen.output_config.format.type, 'json_schema');
});
test('a refused or empty answer is an error, so the word list is used', async () => { const R = require('../reader'); answer = reply(null, 'refusal'); await assert.rejects(R.claude({ text: 'x' })); });
