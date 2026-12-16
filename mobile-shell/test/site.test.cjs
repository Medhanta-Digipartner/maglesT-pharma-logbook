// The site address rules of the start page (www/site.js): node --test test/
const test = require('node:test');
const assert = require('node:assert');
const { parseBase, pageUrl } = require('../www/site.js');
const lead = { product: 'logbook', path: '/entries' };
const clear = { product: 'audit', path: '/field' };

test('a base address is https only, a host with a dot, nothing after it; a bare host gets https://', () => {
  assert.deepStrictEqual(parseBase('plant.example.com'), { base: 'https://plant.example.com' });
  assert.deepStrictEqual(parseBase(' https://Plant.Example.com/ '), { base: 'https://plant.example.com' });
  assert.deepStrictEqual(parseBase('https://plant.example.com:8443'), { base: 'https://plant.example.com:8443' });
  for (const bad of ['', 'http://plant.example.com', 'https://plant.example.com/entries', 'https://plant.example.com/?x=1',
    'https://user:pw@plant.example.com', 'localhost', 'javascript:alert(1)', 'ftp://plant.example.com', 'https://pla nt.example.com']) {
    assert.ok(parseBase(bad).error, bad);
  }
});

test('each app opens its own page on <product>.<base host>; a base that already is the product host is kept', () => {
  assert.strictEqual(pageUrl('https://plant.example.com', lead), 'https://logbook.plant.example.com/entries');
  assert.strictEqual(pageUrl('https://plant.example.com', clear), 'https://audit.plant.example.com/field');
  assert.strictEqual(pageUrl('https://logbook.plant.example.com', lead), 'https://logbook.plant.example.com/entries');
  assert.strictEqual(pageUrl('https://plant.example.com:8443', clear), 'https://audit.plant.example.com:8443/field');
});
