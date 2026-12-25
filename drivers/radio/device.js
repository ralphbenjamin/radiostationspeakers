'use strict';

const Homey = require('homey');
const { loadCover } = require('../../lib/nowplaying');

const POLL_MS = 10000;
const MAX_FAILURES = 3; // a short Wi-Fi hiccup is not worth a warning
const SONG_CHANGE_MS = 2500; // how often to look for the next song around the end of a song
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
    this.poller = this.homey.setInterval(() => this.refresh(), POLL_MS);
    this.songPoller = this.homey.setInterval(() => this.refreshSong(), SONG_CHANGE_MS);
  }

  async onUninit() {
    this.homey.clearInterval(this.poller);
    this.homey.clearInterval(this.songPoller);
    this.homey.clearTimeout(this.swipe);
    this.removed = true;
    if (this.image) await this.image.unregister().catch(this.error);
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

  // Shows the station itself: its name and logo.
  show() {
    return this.display(this.station(), null);
  }

  // Changes the screen one update at a time, so a late song never overwrites a newer station.
  display(station, song) {
    const run = async () => {
      if (song && !this.canShowSong(station)) return;
      const picture = (song && song.cover && await this.loadCover(song.cover))
        || await this.homey.app.getLogo(station.id);
      if (song && !this.canShowSong(station)) return; // loading takes a moment
      await this.setCapabilityValue('speaker_track', song ? song.title : station.name);
      await this.setCapabilityValue('speaker_artist', song
        ? `${song.artist} · ${station.name}`
        : this.getConfig().speaker.name);
      await this.setPicture(picture);
      this.song = this.songKey(station, song);
    };
    const result = (this.screen || Promise.resolve()).then(run);
    this.screen = result.catch(() => {});
    return result;
  }

  songKey(station, song) {
    return song ? [station.id, song.artist, song.title, song.cover].join('|') : null;
  }

  // The user can change the station or stop the radio while a song is being looked up.
  canShowSong(station) {
    return !this.removed && !this.commands && !this.swiping && station === this.station()
      && this.getCapabilityValue('speaker_playing');
  }

  loadCover(url) {
    return loadCover(url);
  }

  // Always the same image with new contents: a Portal that is showing this radio loses its cover
  // when the device gets another image.
  async setPicture(picture) {
    if (this.picture && this.picture.equals(picture)) return;
    this.picture = picture;
    if (this.image) {
      await this.image.update();
    } else {
      this.image = await this.homey.images.createImage();
      this.image.setStream(stream => stream.end(this.picture));
      await this.setAlbumArtImage(this.image);
    }
  }

  // Shows the current song while the radio plays, and the station when there is no song.
  async updateSong() {
    const station = this.station();
    let song = null;
    if (this.getCapabilityValue('speaker_playing')) {
      try {
        song = await this.homey.app.nowPlaying.get(station);
      } catch (error) {
        this.error(error);
        return; // keep what is shown, and try again at the next poll
      }
    }
    if (this.songKey(station, song) === (this.song || null)) return;
    if (!song) await this.show();
    else if (this.canShowSong(station)) await this.display(station, song);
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
      // The speaker gets the address of our own image, which always holds the current cover.
      // That way the speaker's own device in Homey shows the same cover as this radio.
      const logoUrl = (this.image && this.image.cloudUrl) || station.logoUrl;
      if (this.speaker) await this.speaker.play({ ...station, logoUrl });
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
    await this.show();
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

  // Looks for the next song more often when the current one is about to end.
  async refreshSong() {
    if (this.refreshing || !this.getCapabilityValue('speaker_playing')) return;
    if (!this.homey.app.nowPlaying.isChanging(this.station())) return;
    this.refreshing = true;
    try {
      await this.updateSong();
    } catch (error) {
      this.error(error);
    } finally {
      this.refreshing = false;
    }
  }

  async refresh() {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      await this.poll();
      await this.updateSong();
    } catch (error) {
      this.error(error);
    } finally {
      this.refreshing = false;
    }
  }

  async poll() {
    if (!this.speaker || this.commands || this.swiping) return;
    try {
      const status = await this.speaker.status();
      this.failures = 0;
      if (this.commands || this.swiping) return;
      const station = this.playingStation(status);
      // After a restart of this app our image has a new address. A speaker that is still playing
      // has the old one, so start the stream once more to give it the new address.
      if (!this.imageChecked) {
        this.imageChecked = true;
        const address = this.image && this.image.cloudUrl;
        if (station && status.image && address && status.image !== address) {
          await this.setStoreValue('index', this.getStations().indexOf(station));
          await this.show();
          this.play().catch(this.error);
          return;
        }
      }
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
