'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  NowPlaying, parseTriton, parseNpo, parseDpg, parseIcy, pickCover,
} = require('../lib/nowplaying');

const NOW = Date.parse('2026-12-25T11:55:00+01:00');
const cue = (values) => Object.entries(values).map(([key, value]) => `<property name="${key}"><![CDATA[${value}]]></property>`).join('');

test('triton: current song, ended song, no artist', () => {
  const song = {
    cue_title: "Breakfast At Tiffany's", track_artist_name: 'Deep Blue Something', cue_time_start: `${NOW - 60000} `, cue_time_duration: 200000,
  };
  assert.deepEqual(parseTriton(cue(song), NOW), {
    title: "Breakfast At Tiffany's", artist: 'Deep Blue Something', start: NOW - 60000, end: NOW + 140000,
  });
  assert.equal(parseTriton(cue(song), NOW + 300000), null);
  assert.equal(parseTriton(cue({ ...song, track_artist_name: '' }), NOW), null);
  assert.equal(parseTriton('<nowplaying-info-list></nowplaying-info-list>', NOW), null);
});

test('npo: Dutch local time, chart position removed', () => {
  const tracks = [
    { artist: 'Later', title: 'Later', startdatetime: '2026-12-25T11:56:00', enddatetime: '2026-12-25T11:59:00' },
    { artist: 'Tom Petty', title: "#1839: Mary Jane's last dance", startdatetime: '2026-12-25T11:52:04', enddatetime: '2026-12-25T11:56:00', image_url_400x400: 'https://x/a.png' },
  ];
  assert.deepEqual(parseNpo(tracks, NOW), { title: "Mary Jane's last dance", artist: 'Tom Petty', cover: 'https://x/a.png', start: NOW - 176000, end: NOW + 60000 });
  assert.equal(parseNpo(tracks, NOW + 3600000), null);
  assert.equal(parseNpo([], NOW), null);
});

test('dpg: current and ended song', () => {
  const tracks = [{
    title: '2000 Miles', artist: { name: 'PRETENDERS' }, duration: 202, played_at: '2026-12-25T11:53:00+01:00', thumbnail: '/b/a.jpg',
  }];
  assert.deepEqual(parseDpg(tracks, NOW), {
    title: '2000 Miles', artist: 'PRETENDERS', cover: 'https://cdn-radio.dpgmedia.net/site/w480/b/a.jpg', start: NOW - 120000, end: NOW + 82000,
  });
  assert.equal(parseDpg(tracks, NOW + 300000), null);
});

test('icy: song, apostrophe, advertisement', () => {
  assert.deepEqual(parseIcy("StreamTitle='Camille - Rock 'n Roll';StreamUrl='';"), { artist: 'Camille', title: "Rock 'n Roll" });
  assert.equal(parseIcy("StreamTitle='';adw_ad='true';"), null);
  assert.equal(parseIcy("StreamTitle='Efteling Kids Radio';"), null);
});

test('cover: only when title and artist match', () => {
  const results = [
    { artistName: 'Karaoke Band', trackName: 'Merry Christmas', artworkUrl100: 'https://x/1/100x100bb.jpg' },
    { artistName: 'Ed Sheeran & Elton John', trackName: 'Merry Christmas', artworkUrl100: 'https://x/2/100x100bb.jpg' },
  ];
  assert.equal(pickCover(results, { artist: 'Ed Sheeran ft. Elton John', title: 'Merry Christmas (Radio Edit)' }), 'https://x/2/600x600bb.jpg');
  assert.equal(pickCover(results, { artist: 'Wham!', title: 'Merry Christmas' }), null);
  assert.equal(pickCover([], { artist: 'A', title: 'B' }), null);
  const celine = [{ artistName: 'Céline Dion', trackName: 'I Met an Angel (On Christmas Day)', artworkUrl100: 'https://x/3/100x100bb.jpg' }];
  assert.equal(pickCover(celine, { artist: 'Celine Dion', title: 'I Met An Angel (On Christmas Day)' }), 'https://x/3/600x600bb.jpg');
});

test('shared cache, and a failing cover search keeps the song', async () => {
  let requests = 0;
  const nowPlaying = new NowPlaying({
    find: { fake: async () => {
      requests++;
      return { title: 'T', artist: 'A' };
    } },
    search: async () => {
      throw new Error('offline');
    },
  });
  const station = { id: 's', nowPlaying: { type: 'fake' } };
  const [first] = await Promise.all([nowPlaying.get(station), nowPlaying.get(station)]);
  assert.deepEqual(first, { title: 'T', artist: 'A', cover: null });
  assert.equal(requests, 1);
  assert.equal(await nowPlaying.get({ id: 'bnr' }), null);
});

test('an outdated answer does not replace a song that is still on', async () => {
  const now = Date.now();
  const song = (title, start, end) => ({ title, artist: 'A', cover: 'c', start: now + start, end: now + end });
  const answers = [song('new', -10, 60), null, song('old', -200, -5), song('next', -1, 100), null];
  const nowPlaying = new NowPlaying({ cacheMs: 0, find: { fake: async () => answers.shift() } });
  const station = { id: 's', nowPlaying: { type: 'fake' } };
  const titles = [];
  for (let i = 0; i < 4; i++) titles.push((await nowPlaying.get(station)).title);
  assert.deepEqual(titles, ['new', 'new', 'new', 'next']);
  await new Promise(resolve => {
    setTimeout(resolve, 120);
  });
  assert.equal(await nowPlaying.get(station), null, 'the song is over');
});

test('looks more often around the end of a song', async () => {
  const now = Date.now();
  let requests = 0;
  const nowPlaying = new NowPlaying({
    cacheMs: 60000,
    find: { fake: async (source) => {
      requests++;
      return { title: 'T', artist: 'A', cover: 'c', start: now - 1000, end: now + source.left };
    } },
  });
  const far = { id: 'far', nowPlaying: { type: 'fake', left: 120000 } };
  const near = { id: 'near', nowPlaying: { type: 'fake', left: 1000 } };
  await nowPlaying.get(far);
  await nowPlaying.get(near);
  assert.equal(nowPlaying.isChanging(far), false);
  assert.equal(nowPlaying.isChanging(near), true);
  assert.equal(nowPlaying.isChanging({ id: 'unknown' }), false);
  await nowPlaying.get(far);
  assert.equal(requests, 2, 'a song that is far from its end is cached');
});

test('a station that announces ahead of the speaker is shown with a delay', async () => {
  const now = Date.now();
  let answer = { title: 'A', artist: 'X', cover: 'c', start: now - 5000, end: now + 10000 };
  const nowPlaying = new NowPlaying({ cacheMs: 0, find: { fake: async () => answer } });
  const station = { id: 's', nowPlaying: { type: 'fake', delay: 0.2 } };
  assert.equal((await nowPlaying.get(station)).title, 'A');
  answer = { title: 'B', artist: 'X', cover: 'c', start: Date.now(), end: now + 60000 };
  assert.equal((await nowPlaying.get(station)).title, 'A', 'announced, not yet audible');
  assert.equal(nowPlaying.isChanging(station), true);
  answer = null; // an answer that fails in between doesn't lose the announcement
  assert.equal((await nowPlaying.get(station)).title, 'A');
  await new Promise(resolve => {
    setTimeout(resolve, 250);
  });
  assert.equal((await nowPlaying.get(station)).title, 'B');
});

test('the next song is read from the stream before the station announces it', async () => {
  const now = Date.now();
  const old = { title: 'Old', artist: 'X', cover: 'c', start: now - 100000, end: now + 1000 };
  let announced = old;
  let heard = { title: 'old', artist: 'x' };
  let probes = 0;
  const nowPlaying = new NowPlaying({
    cacheMs: 0,
    search: async () => 'found',
    find: {
      fake: async () => announced,
      icy: async () => {
        probes++;
        return heard;
      },
    },
  });
  const station = { id: 's', nowPlaying: { type: 'fake', stream: true } };
  assert.equal((await nowPlaying.get(station)).title, 'Old');
  assert.equal((await nowPlaying.get(station)).title, 'Old', 'the stream still has the same song');
  assert.equal(probes, 1);
  heard = { title: 'New', artist: 'Y' };
  assert.deepEqual(await nowPlaying.get(station), { title: 'New', artist: 'Y', cover: 'found' });
  assert.equal((await nowPlaying.get(station)).title, 'New', 'the station still announces the old song');
  announced = { title: 'New (Radio Edit)', artist: 'Y & Z', start: now - 3000, end: now + 60000 };
  assert.deepEqual(await nowPlaying.get(station), { title: 'New', artist: 'Y', cover: 'found' }, 'confirmed, same names');
  probes = 0;
  announced = old;
  assert.equal((await nowPlaying.get(station)).title, 'New');
  assert.equal(probes, 0, 'no need to read the stream in the middle of a song');
});

test('a title in the stream that the station never announces disappears', async () => {
  const now = Date.now();
  const nowPlaying = new NowPlaying({
    cacheMs: 0,
    search: async () => null,
    find: {
      fake: async () => ({ title: 'Old', artist: 'X', start: now - 100000, end: now + 1000 }),
      icy: async () => ({ title: 'New', artist: 'Y' }),
    },
  });
  const station = { id: 's', nowPlaying: { type: 'fake', stream: true } };
  await nowPlaying.get(station);
  assert.equal((await nowPlaying.get(station)).title, 'New');
  nowPlaying.last.get('s').end = Date.now() - 1;
  assert.equal((await nowPlaying.get(station)).title, 'Old', 'back to what the station says');
});

test('cover: a title written with or without a space is the same', () => {
  const results = [{ trackName: 'Wonderful Christmastime (Remastered 2011)', artistName: 'Paul McCartney', artworkUrl100: 'https://x/100x100bb.jpg' }];
  assert.equal(pickCover(results, { title: 'Wonderful Christmas Time', artist: 'Paul McCartney' }), 'https://x/600x600bb.jpg');
});
