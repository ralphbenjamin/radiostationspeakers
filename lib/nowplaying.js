'use strict';

// Finds the current song of a station and its cover. Returns null when there is none:
// talk, commercials, or a station without a source. The logo of the station is shown then.
const REQUEST_MS = 8000;
const EARLY_MS = 20000; // a source can be a little ahead of the clock
const GRACE_MS = 30000; // the speaker plays behind the source, so keep a song that has just ended
const UNCONFIRMED_MS = 30000; // how long a song from the stream stays without the station announcing it
const COVER_SIZE = 600;
const CHANGING_CACHE_MS = 2000;
const LISTEN_MS = 1500;

async function request(url, options) {
  const response = await fetch(url, { signal: AbortSignal.timeout(REQUEST_MS), ...options });
  if (!response.ok) throw new Error(`${response.status} van ${new URL(url).host}`);
  return response;
}

const isCurrent = (start, duration, now) => now >= start - EARLY_MS && now < start + duration + GRACE_MS;

const sources = {

  // Triton Digital, the streaming provider of Talpa, Mediahuis and others.
  async triton({ mount }, now) {
    const response = await request(`https://np.tritondigital.com/public/nowplaying?mountName=${mount}&numberToFetch=1&eventType=track`);
    return parseTriton(await response.text(), now);
  },

  async npo({ site }, now) {
    const { data } = await (await request(`https://www.${site}.nl/api/tracks`)).json();
    return parseNpo(data, now);
  },

  // DPG Media: Qmusic and Joe.
  async dpg({ site }, now) {
    const { played_tracks: tracks } = await (await request(`https://api.${site}.nl/2.4/tracks/plays?limit=1`)).json();
    return parseDpg(tracks, now);
  },

  // Song title inside the stream itself. A stream starts with the last seconds once more, so
  // the first title is an old one: keep listening until the stream is up to date.
  async icy(source, now, { url }) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), REQUEST_MS);
    try {
      const response = await fetch(url, { headers: { 'Icy-MetaData': '1' }, signal: abort.signal });
      const interval = Number(response.headers.get('icy-metaint'));
      if (!interval) return null;
      const until = Date.now() + LISTEN_MS;
      let data = Buffer.alloc(0);
      let metadata = null;
      for await (const chunk of response.body) {
        data = Buffer.concat([data, chunk]);
        while (data.length > interval && data.length > interval + data[interval] * 16) {
          const length = data[interval] * 16;
          if (length) metadata = data.toString('utf8', interval + 1, interval + 1 + length); // empty: unchanged
          data = data.subarray(interval + 1 + length);
        }
        if (Date.now() > until) break;
      }
      return metadata === null ? null : parseIcy(metadata);
    } finally {
      clearTimeout(timer);
      abort.abort();
    }
  },

};

function parseTriton(xml, now) {
  const property = name => {
    const match = new RegExp(`name="${name}"><!\\[CDATA\\[([\\s\\S]*?)\\]\\]>`).exec(xml);
    return match ? match[1].trim() : '';
  };
  const title = property('cue_title');
  const artist = property('track_artist_name');
  if (!title || !artist) return null;
  const start = Number(property('cue_time_start'));
  const duration = Number(property('cue_time_duration'));
  if (!isCurrent(start, duration, now)) return null;
  return {
    title, artist, start, end: start + duration,
  };
}

function parseNpo(tracks, now) {
  // Times are in Dutch local time, without a time zone.
  const local = time => new Date(time).toLocaleString('sv-SE', { timeZone: 'Europe/Amsterdam' }).replace(' ', 'T');
  const track = (tracks || []).find(({ startdatetime: start, enddatetime: end }) => (
    start <= local(now) && end > local(now - GRACE_MS)));
  if (!track || !track.title || !track.artist) return null;
  return {
    title: track.title.replace(/^#\d+:\s*/, ''), // position in the Top 2000
    artist: track.artist,
    cover: track.image_url_400x400 || undefined,
    // Relative to now, which avoids converting from Dutch local time.
    start: now + Date.parse(`${track.startdatetime}Z`) - Date.parse(`${local(now)}Z`),
    end: now + Date.parse(`${track.enddatetime}Z`) - Date.parse(`${local(now)}Z`),
  };
}

function parseDpg(tracks, now) {
  const [track] = tracks || [];
  if (!track || !track.title || !track.artist) return null;
  const start = Date.parse(track.played_at);
  const duration = track.duration * 1000;
  if (!isCurrent(start, duration, now)) return null;
  return {
    start,
    end: start + duration,
    title: track.title,
    artist: track.artist.name,
    cover: track.thumbnail ? `https://cdn-radio.dpgmedia.net/site/w480${track.thumbnail}` : undefined,
  };
}

function parseIcy(metadata) {
  const [, text = ''] = /StreamTitle='(.*?)';/.exec(metadata) || [];
  const [artist, ...title] = text.split(' - ');
  return title.length ? { title: title.join(' - ').trim(), artist: artist.trim() } : null;
}

const simplify = text => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase() // Céline = Celine
  .replace(/\(.*?\)|\[.*?\]/g, ' ')
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

const artists = text => text.split(/\s*(?:,|&|\+|\/|\bx\b|\bft\b\.?|\bfeat\b\.?|\bfeaturing\b|\band\b|\ben\b)\s*/i)
  .map(simplify).filter(Boolean);

// No cover is better than the wrong one, so both the title and an artist have to match.
function pickCover(results, { title, artist }) {
  const compact = text => simplify(text).replace(/ /g, ''); // Christmas Time = Christmastime
  const wanted = compact(title);
  const match = results.find(result => {
    const found = compact(result.trackName || '');
    const names = artists(result.artistName || '');
    return wanted && found && (found.startsWith(wanted) || wanted.startsWith(found))
      && artists(artist).some(name => names.includes(name));
  });
  return match && match.artworkUrl100
    ? match.artworkUrl100.replace(/\/\d+x\d+bb\./, `/${COVER_SIZE}x${COVER_SIZE}bb.`)
    : null;
}

async function searchCover(track) {
  const term = `${artists(track.artist)[0] || ''} ${simplify(track.title)}`;
  const response = await request(`https://itunes.apple.com/search?${new URLSearchParams({
    term, country: 'NL', media: 'music', entity: 'song', limit: '10',
  })}`);
  return pickCover((await response.json()).results, track);
}

const sameSong = (a, b) => {
  const [one, other] = [simplify(a.title), simplify(b.title)];
  return Boolean(one && other) && (one.startsWith(other) || other.startsWith(one));
};

// A song stays until a newer one is announced. A song that was heard in the stream is newer
// than the one it followed, although the station announces it with an earlier start.
function keep(current, found) {
  if (!found) return current;
  if (current.heard === undefined) return found.start < current.start ? current : found;
  if (found.start <= current.heard) return current;
  return sameSong(found, current) ? { ...current, end: found.end, heard: undefined } : found;
}

class NowPlaying {

  constructor({ cacheMs = 9000, find = sources, search = searchCover } = {}) {
    Object.assign(this, { cacheMs, find, search });
    this.stations = new Map();
    this.last = new Map();
    this.pending = new Map();
    this.covers = new Map();
  }

  // Radios with the same station share the result.
  get(station) {
    if (!station.nowPlaying) return Promise.resolve(null);
    const cached = this.stations.get(station.id);
    const cacheMs = this.isChanging(station) ? Math.min(this.cacheMs, CHANGING_CACHE_MS) : this.cacheMs;
    if (cached && Date.now() - cached.time < cacheMs) return cached.track;
    const track = this.fetch(station);
    this.stations.set(station.id, { time: Date.now(), track });
    return track;
  }

  // True around the end of the current song: the next one can be announced any moment.
  // Stations announce a song up to 20 seconds after it has started.
  isChanging(station) {
    const waiting = this.pending.get(station.id);
    if (waiting) return Date.now() > waiting.start - CHANGING_CACHE_MS;
    const last = this.last.get(station.id);
    return Boolean(last && Date.now() > last.end - 5000 && Date.now() < last.end + 40000);
  }

  // Times are those of the speaker, which plays `delay` seconds behind the announcement of the
  // station. A song that is announced but not yet audible waits in `pending`.
  async fetch(station) {
    const { type, delay = 0, stream } = station.nowPlaying;
    const delayMs = delay * 1000;
    const now = Date.now();
    const last = this.last.get(station.id);
    const waiting = this.pending.get(station.id);
    let found = await this.find[type](station.nowPlaying, now, station);
    if (found) found = { ...found, start: found.start + delayMs, end: found.end + delayMs };

    // The stream itself has the next song before the station announces it.
    if (stream && last && !waiting && this.isChanging(station) && !(found && found.start > last.start)) {
      const heard = await this.find.icy(station.nowPlaying, now, station).catch(() => null);
      if (heard && !sameSong(heard, last)) {
        found = {
          ...heard, start: now + delayMs, end: now + delayMs + UNCONFIRMED_MS, heard: last.start,
        };
      }
    }

    const newest = waiting ? keep(waiting, found) : found;
    let track;
    if (newest && newest.start > now) {
      this.pending.set(station.id, newest);
      track = last && now < last.end + GRACE_MS ? last : null;
    } else {
      this.pending.delete(station.id);
      // Servers of a station can be out of step: don't go back to an older answer while a song is on.
      track = last && last.end > now ? keep(last, newest) : newest;
    }
    this.last.set(station.id, track || null);
    return track && { title: track.title, artist: track.artist, cover: await this.cover(track) };
  }

  async cover(track) {
    const key = `${track.artist}|${track.title}`;
    if (!this.covers.has(key)) {
      if (this.covers.size >= 50) this.covers.delete(this.covers.keys().next().value);
      try {
        this.covers.set(key, track.cover || await this.search(track));
      } catch (error) {
        return null; // try again next time
      }
    }
    return this.covers.get(key);
  }

}

// Returns null when the cover can't be loaded, the logo is shown then.
async function loadCover(url) {
  try {
    const response = await request(url);
    if (!/^image\//.test(response.headers.get('content-type'))) return null;
    return Buffer.from(await response.arrayBuffer());
  } catch (error) {
    return null;
  }
}

module.exports = {
  NowPlaying, sources, loadCover, parseTriton, parseNpo, parseDpg, parseIcy, pickCover,
};
