'use strict';

const fs = require('fs');
const path = require('path');
const Homey = require('homey');
const { CastSpeaker } = require('./lib/cast');
const { HeosSpeaker } = require('./lib/heos');
const { NowPlaying } = require('./lib/nowplaying');
const stations = require('./data/stations.json');

const TYPES = {
  cast: { Speaker: CastSpeaker, discovery: 'googlecast', name: result => result.txt.fn },
  heos: { Speaker: HeosSpeaker, discovery: 'heos', name: result => result.name },
};

class RadioApp extends Homey.App {

  async onInit() {
    this.stations = new Map(stations.map(station => [station.id, station]));
    this.speakers = new Map();
    this.images = new Map();
    this.nowPlaying = new NowPlaying();
    // Start searching now, so the speakers are known when the user adds a radio.
    this.listSpeakers();
  }

  async onUninit() {
    for (const speaker of this.speakers.values()) speaker.close();
  }

  discovered(type) {
    return this.homey.discovery.getStrategy(TYPES[type].discovery).getDiscoveryResults();
  }

  listSpeakers() {
    return Object.keys(TYPES)
      .flatMap(type => Object.values(this.discovered(type)).map(result => ({
        type,
        id: result.id,
        name: TYPES[type].name(result) || result.name || result.id,
        host: result.address,
        port: result.port,
      })))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  // Radios on the same speaker share one connection.
  getSpeaker({ type, id, host, port }) {
    const key = `${type}:${id}`;
    if (!this.speakers.has(key)) {
      const { Speaker } = TYPES[type];
      this.speakers.set(key, new Speaker(() => {
        const result = this.discovered(type)[id];
        return result ? { host: result.address, port: result.port } : { host, port };
      }));
    }
    return this.speakers.get(key);
  }

  // One image per station: the Homey app can keep showing an old cover when one image is reused.
  getLogo(id) {
    if (!this.images.has(id)) {
      const creating = this.homey.images.createImage().then(image => {
        image.setStream(stream => fs.createReadStream(path.join(__dirname, 'assets/stations', `${id}.png`)).pipe(stream));
        return image;
      });
      creating.catch(() => this.images.delete(id));
      this.images.set(id, creating);
    }
    return this.images.get(id);
  }

}

module.exports = RadioApp;
