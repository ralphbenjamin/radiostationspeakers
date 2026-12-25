'use strict';

const Homey = require('homey');

const POLL_MS = 10000;
const MAX_FAILURES = 3; // a short Wi-Fi hiccup is not worth a warning
const SWIPE_MS = 700; // wait until the user stops swiping before changing the stream

class RadioDevice extends Homey.Device {

  async onInit() {
    this.registerCapabilityListener('speaker_playing', playing => (playing ? this.play() : this.stop()));
    this.registerCapabilityListener('speaker_next', () => this.step(1));
    this.registerCapabilityListener('speaker_prev', () => this.step(-1));
    if (this.hasCapability('volume_set')) {
      this.registerCapabilityListener('volume_set', async volume => {
        if (this.speaker) await this.speaker.setVolume(volume);
      });
    }
    await this.setup();
    this.poller = this.homey.setInterval(() => this.poll(), POLL_MS);
  }

  async onUninit() {
    this.homey.clearInterval(this.poller);
    this.homey.clearTimeout(this.swipe);
  }

  async setup() {
    const { speaker } = this.getConfig();
    // Type "flow": the user plays the stream with a Flow, on a speaker this app can't control.
    this.speaker = speaker.type === 'flow' ? null : this.homey.app.getSpeaker(speaker);
    await this.show();
    await this.poll();
  }

  getConfig() {
    return { stations: this.getStoreValue('stations'), speaker: this.getStoreValue('speaker') };
  }

  async configure({ stations, speaker }) {
    const current = this.station();
    if (this.getCapabilityValue('speaker_playing')) await this.stop().catch(this.error);
    await this.setStoreValue('stations', stations);
    await this.setStoreValue('speaker', speaker);
    await this.setStoreValue('index', Math.max(0, stations.indexOf(current && current.id)));
    if (speaker.type === 'flow' && this.hasCapability('volume_set')) {
      await this.removeCapability('volume_set');
    } else if (speaker.type !== 'flow' && !this.hasCapability('volume_set')) {
      await this.addCapability('volume_set');
      this.registerCapabilityListener('volume_set', async volume => {
        if (this.speaker) await this.speaker.setVolume(volume);
      });
    }
    await this.setup();
  }

  getStations() {
    return this.getStoreValue('stations').map(id => this.homey.app.stations.get(id)).filter(Boolean);
  }

  station() {
    const stations = this.getStations();
    return stations[this.getStoreValue('index') || 0] || stations[0];
  }

  async show() {
    const station = this.station();
    await this.setCapabilityValue('speaker_track', station.name);
    await this.setCapabilityValue('speaker_artist', this.getConfig().speaker.name);
    await this.setAlbumArtImage(await this.homey.app.getLogo(station.id));
  }

  async step(direction) {
    const { length } = this.getStations();
    const index = this.getStations().indexOf(this.station());
    await this.setStoreValue('index', (index + direction + length) % length);
    const resume = this.getCapabilityValue('speaker_playing');
    if (resume) {
      this.homey.clearTimeout(this.swipe);
      this.swiping = true;
      this.swipe = this.homey.setTimeout(() => {
        this.swiping = false;
        this.play().catch(this.error);
      }, SWIPE_MS);
    }
    await this.show();
  }

  async playStation(id) {
    const index = this.getStations().findIndex(station => station.id === id);
    if (index < 0) throw new Error(this.homey.__('error.station'));
    await this.setStoreValue('index', index);
    await this.show();
    await this.play();
  }

  async play() {
    this.cancelSwipe();
    const station = this.station();
    await this.command(async () => {
      if (this.speaker) await this.speaker.play(station);
      await this.setCapabilityValue('speaker_playing', true);
    });
    this.driver.startedCard.trigger(this, {
      station: station.name, url: station.url, speaker: this.getConfig().speaker.name,
    }).catch(this.error);
  }

  async stop() {
    this.cancelSwipe();
    await this.command(async () => {
      // Leave the speaker alone when something else is playing on it by now.
      if (this.speaker && this.isMine(await this.speaker.status())) await this.speaker.stop();
      await this.setCapabilityValue('speaker_playing', false);
    });
    this.driver.stoppedCard.trigger(this).catch(this.error);
  }

  cancelSwipe() {
    this.homey.clearTimeout(this.swipe);
    this.swiping = false;
  }

  // Runs commands one by one, and keeps the poller from reporting a state halfway.
  command(run) {
    this.commands = (this.commands || 0) + 1;
    const result = (this.queue || Promise.resolve()).then(run);
    this.queue = result.then(() => this.unsetWarning(), async error => {
      await this.setCapabilityValue('speaker_playing', false);
      await this.setWarning(error.message);
    }).catch(this.error).finally(() => {
      this.commands--;
    });
    return result;
  }

  // The station of this radio the speaker is playing, if any.
  playingStation({ playing, url, title }) {
    if (!playing) return undefined;
    return this.getStations().find(station => station.url === url || station.name === title);
  }

  isMine(status) {
    return Boolean(this.playingStation(status));
  }

  async poll() {
    if (!this.speaker || this.commands || this.swiping) return;
    try {
      const status = await this.speaker.status();
      this.failures = 0;
      if (this.commands || this.swiping) return;
      const station = this.playingStation(status);
      if (station && station !== this.station()) {
        await this.setStoreValue('index', this.getStations().indexOf(station));
        await this.show();
      }
      await this.setCapabilityValue('speaker_playing', Boolean(station));
      if (Number.isFinite(status.volume)) {
        await this.setCapabilityValue('volume_set', Math.min(1, Math.max(0, status.volume)));
      }
      if (!this.getAvailable()) await this.setAvailable();
    } catch (error) {
      this.failures = (this.failures || 0) + 1;
      if (this.failures >= MAX_FAILURES && this.getAvailable()) {
        this.error(error);
        await this.setUnavailable(this.homey.__('error.speaker')).catch(this.error);
      }
    }
  }

}

module.exports = RadioDevice;
