'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

// The 'homey' module only exists on a Homey.
class Device {}
const load = Module._load;
Module._load = (name, ...rest) => (name === 'homey' ? { App: class {}, Driver: class {}, Device } : load(name, ...rest));
const RadioDevice = require('../drivers/radio/device');
const stations = require('../data/stations.json');

const wait = ms => new Promise(resolve => {
  setTimeout(resolve, ms);
});
const [one, two, three] = stations;

async function createRadio({ type = 'cast', current = { playing: false, volume: 0.3 } } = {}) {
  const store = { stations: [one.id, two.id, three.id], speaker: { type, id: 'k', name: 'Keuken' }, index: 0 };
  const values = { speaker_playing: false };
  const listeners = {};
  const events = [];
  const songs = {};
  const imageUpdates = [];
  const assignedImages = [];
  const speaker = {
    current,
    played: [],
    stops: 0,
    async status() {
      if (this.offline) throw new Error('offline');
      return this.current;
    },
    async play(station) {
      if (this.broken) throw new Error('kapot');
      this.played.push(station.name);
      this.art = station.logoUrl;
      this.current = {
        playing: true, volume: 0.3, url: station.url, title: station.name, image: station.logoUrl,
      };
    },
    async stop() {
      this.stops++;
      this.current = { playing: false, volume: 0.3 };
    },
    async setVolume(volume) {
      this.current.volume = volume;
    },
  };
  const radio = new RadioDevice();
  let available = true;
  let warning = null;
  const capabilities = new Set(['speaker_playing', ...(type === 'flow' ? [] : ['volume_set'])]);
  Object.assign(radio, {
    homey: {
      app: { stations: new Map(stations.map(item => [item.id, item])), getSpeaker: () => speaker, getLogo: async id => Buffer.from(id), nowPlaying: { get: async station => songs[station.id] || null } },
      images: {
        createImage: async () => {
          let source;
          const show = () => source({
            end: data => {
              values.logo = String(data);
            },
          });
          return {
            cloudUrl: 'https://cloud/image',
            setStream: callback => {
              source = callback;
            },
            show,
            update: async () => {
              imageUpdates.push(values.speaker_track);
              show();
            },
          };
        },
      },
      setInterval: () => 0, clearInterval() {}, setTimeout, clearTimeout, __: key => key,
    },
    driver: {
      startedCard: { trigger: async (device, tokens) => events.push(tokens.station) },
      stoppedCard: { trigger: async () => events.push('stop') },
    },
    hasCapability: name => capabilities.has(name),
    addCapability: async name => capabilities.add(name),
    removeCapability: async name => capabilities.delete(name),
    registerCapabilityListener: (name, listener) => {
      listeners[name] = listener;
    },
    getStoreValue: key => store[key],
    setStoreValue: async (key, value) => {
      store[key] = value;
    },
    getCapabilityValue: name => values[name],
    setCapabilityValue: async (name, value) => {
      values[name] = value;
    },
    setAlbumArtImage: async image => {
      assignedImages.push(image);
      image.show();
    },
    loadCover: async url => (url.includes('broken') ? null : Buffer.from(url)),
    getAvailable: () => available,
    setAvailable: async () => {
      available = true;
    },
    setUnavailable: async () => {
      available = false;
    },
    setWarning: async message => {
      warning = message;
    },
    unsetWarning: async () => {
      warning = null;
    },
    error() {},
  });
  await radio.onInit();
  return {
    radio, speaker, values, listeners, store, songs, imageUpdates, assignedImages, events, state: () => ({ available, warning }), capabilities,
  };
}

test('shows logo, station, speaker and volume', async () => {
  const { values } = await createRadio();
  assert.deepEqual(values, {
    speaker_playing: false, speaker_track: one.name, speaker_artist: 'Keuken', logo: one.id, volume_set: 0.3,
  });
});

test('swiping while stopped only selects, and wraps around', async () => {
  const { listeners, values, speaker } = await createRadio();
  await listeners.speaker_prev();
  assert.equal(values.logo, three.id);
  await listeners.speaker_next();
  assert.equal(values.logo, one.id);
  assert.deepEqual(speaker.played, []);
});

test('fast swiping while playing starts only the last station', async () => {
  const {
    listeners, values, speaker, radio, events,
  } = await createRadio();
  await listeners.speaker_playing(true);
  await listeners.speaker_next();
  await listeners.speaker_next();
  await radio.poll();
  assert.equal(values.logo, three.id, 'the poller does not jump back during a swipe');
  await wait(800);
  assert.deepEqual(speaker.played, [one.name, three.name]);
  assert.deepEqual(events, [one.name, three.name]);
});

test('stop right after a swipe stays stopped', async () => {
  const { listeners, values, speaker } = await createRadio();
  await listeners.speaker_playing(true);
  await listeners.speaker_next();
  await listeners.speaker_playing(false);
  await wait(800);
  assert.equal(values.speaker_playing, false);
  assert.deepEqual(speaker.played, [one.name]);
});

test('other music on the speaker turns the radio off and is not stopped', async () => {
  const {
    listeners, values, speaker, radio,
  } = await createRadio();
  await listeners.speaker_playing(true);
  speaker.current = { playing: true, volume: 0.6, url: 'spotify', title: 'x' };
  await listeners.speaker_playing(false);
  assert.equal(speaker.stops, 0);
  await wait(0);
  await radio.poll();
  assert.equal(values.speaker_playing, false);
  assert.equal(values.volume_set, 0.6);
});

test('a station started by another radio on the same speaker is followed', async () => {
  const { radio, speaker, values } = await createRadio();
  await speaker.play(two);
  await radio.poll();
  assert.equal(values.logo, two.id);
  assert.equal(values.speaker_playing, true);
});

test('errors are shown and a speaker can come back', async () => {
  const {
    radio, speaker, listeners, values, state,
  } = await createRadio();
  speaker.broken = true;
  await assert.rejects(listeners.speaker_playing(true), /kapot/);
  assert.equal(values.speaker_playing, false);
  await wait(0);
  assert.equal(state().warning, 'kapot');
  speaker.broken = false;
  await listeners.speaker_playing(true);
  await wait(0);
  assert.equal(state().warning, null);
  speaker.offline = true;
  await radio.poll();
  await radio.poll();
  assert.equal(state().available, true);
  await radio.poll();
  assert.equal(state().available, false);
  speaker.offline = false;
  await radio.poll();
  assert.equal(state().available, true);
});

test('flow speaker: triggers with the station, no volume', async () => {
  const {
    radio, listeners, values, events, capabilities,
  } = await createRadio({ type: 'flow' });
  await listeners.speaker_playing(true);
  await radio.poll();
  assert.equal(values.speaker_playing, true);
  await listeners.speaker_playing(false);
  assert.deepEqual(events, [one.name, 'stop']);
  await radio.configure({ stations: [two.id], speaker: { type: 'cast', id: 'k', name: 'Keuken' } });
  assert.ok(capabilities.has('volume_set'));
  assert.equal(values.logo, two.id);
});

test('play a station by id', async () => {
  const { radio, speaker } = await createRadio();
  await radio.playStation(two.id);
  assert.deepEqual(speaker.played, [two.name]);
  assert.equal(speaker.art, 'https://cloud/image', 'the speaker shows the cover of the radio');
  await assert.rejects(radio.playStation('nope'), /error.station/);
});

test('shows the song with its cover while playing, and the station when it ends or stops', async () => {
  const {
    radio, listeners, values, songs, imageUpdates, assignedImages,
  } = await createRadio();
  songs[one.id] = { title: 'Mistletoe', artist: 'Justin Bieber', cover: 'https://x/1.jpg' };
  await radio.refresh();
  assert.equal(values.speaker_track, one.name, 'no song while stopped');
  await listeners.speaker_playing(true);
  await wait(0);
  await radio.refresh();
  assert.equal(values.speaker_track, 'Mistletoe');
  assert.equal(values.speaker_artist, `Justin Bieber · ${one.name}`);
  assert.equal(values.logo, 'https://x/1.jpg');
  await radio.refresh();
  assert.equal(imageUpdates.length, 1, 'the same song does not refresh the screen');

  songs[one.id] = { title: 'Volgende', artist: 'Iemand', cover: 'https://x/2.jpg' };
  await radio.refresh();
  assert.equal(values.logo, 'https://x/2.jpg');

  for (const cover of [null, 'https://x/broken.jpg']) {
    songs[one.id] = { title: `Zonder hoes ${cover}`, artist: 'Iemand', cover };
    await radio.refresh();
    assert.equal(values.speaker_track, `Zonder hoes ${cover}`);
    assert.equal(values.logo, one.id, 'the logo is shown without a cover');
  }

  delete songs[one.id];
  await radio.refresh();
  assert.equal(values.speaker_track, one.name);

  songs[one.id] = { title: 'A', artist: 'B', cover: 'https://x/3.jpg' };
  await radio.refresh();
  await listeners.speaker_playing(false);
  assert.equal(values.speaker_track, one.name);
  assert.equal(values.speaker_artist, 'Keuken');
  assert.equal(values.logo, one.id);
  assert.equal(assignedImages.length, 1, 'the Portal keeps the same image all the time');
});

test('a late song does not overwrite the next station', async () => {
  const { radio, listeners, values } = await createRadio();
  await listeners.speaker_playing(true);
  await wait(0);
  let answer;
  radio.homey.app.nowPlaying.get = () => new Promise(resolve => {
    answer = resolve;
  });
  const refresh = radio.refresh();
  await wait(5);
  await listeners.speaker_next();
  answer({ title: 'Te laat', artist: 'X', cover: 'https://x/3.jpg' });
  await refresh;
  assert.equal(values.speaker_track, two.name);
  assert.equal(values.logo, two.id);
  await listeners.speaker_playing(false);
});

test('after a restart of the app a playing speaker gets the new image address, once', async () => {
  const current = {
    playing: true, volume: 0.3, url: two.url, title: two.name, image: 'https://cloud/old-image',
  };
  const { radio, speaker, values } = await createRadio({ current });
  await wait(0);
  assert.deepEqual(speaker.played, [two.name]);
  assert.equal(speaker.art, 'https://cloud/image');
  assert.equal(values.logo, two.id);
  speaker.current.image = 'https://cloud/other-radio';
  await radio.poll();
  assert.equal(speaker.played.length, 1, 'only checked at startup');
});
