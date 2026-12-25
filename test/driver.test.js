'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const load = Module._load;
Module._load = (name, ...rest) => (name === 'homey' ? { Driver: class {} } : load(name, ...rest));
const RadioDriver = require('../drivers/radio/driver');
const stations = require('../data/stations.json');

test('the setup screen gets a logo and an icon for every station', async () => {
  const driver = new RadioDriver();
  driver.homey = { app: { stations: new Map(stations.map(item => [item.id, item])), listSpeakers: () => [] } };
  const handlers = {};
  await driver.onPair({
    setHandler: (name, handler) => {
      handlers[name] = handler;
    },
  });
  const result = await handlers.init();
  assert.equal(result.stations.length, stations.length);
  assert.ok(result.stations.every(({ logo }) => logo.length > 1000));
  for (const { id, icon } of result.stations) {
    assert.ok(icon && fs.existsSync(path.join(__dirname, '../drivers/radio/assets', icon)), id);
  }
});

test('station icons are centered', () => {
  const directory = path.join(__dirname, '../drivers/radio/assets/stations');
  for (const file of fs.readdirSync(directory)) {
    const [, d] = / d="([^"]+)"/.exec(fs.readFileSync(path.join(directory, file), 'utf8'));
    const numbers = d.match(/-?\d+(\.\d+)?/g).map(Number);
    for (const axis of [0, 1]) {
      const values = numbers.filter((value, index) => index % 2 === axis);
      const center = (Math.min(...values) + Math.max(...values)) / 2;
      assert.ok(Math.abs(center - 480) < 10, `${file}: ${axis ? 'y' : 'x'} = ${center}`);
    }
  }
});
