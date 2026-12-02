const test = require('node:test');
const assert = require('node:assert');
const { cardText } = require('../status.js');

const reply = (status, body) => async () => ({ ok: status < 400, status, json: async () => body });

test('a server error reads as unavailable, not as local', async () => {
  assert.equal(await cardText(reply(500, { error: 'db locked', local: true })), 'Status unavailable');
});
test('a good answer reads as local', async () => {
  assert.equal(await cardText(reply(200, { local: true })), 'Running on this computer');
});
