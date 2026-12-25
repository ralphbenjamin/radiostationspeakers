'use strict';

const { existsSync } = require('fs');
const fs = require('fs/promises');
const path = require('path');
const Homey = require('homey');

class RadioDriver extends Homey.Driver {

  async onInit() {
    this.startedCard = this.homey.flow.getDeviceTriggerCard('station_started');
    this.stoppedCard = this.homey.flow.getDeviceTriggerCard('radio_stopped');

    this.homey.flow.getActionCard('play_station')
      .registerRunListener(({ device, station }) => device.playStation(station.id))
      .registerArgumentAutocompleteListener('station', (query, { device }) => device.getStations()
        .filter(({ name }) => name.toLowerCase().includes(query.toLowerCase()))
        .map(({
          id, name, genre, logoUrl,
        }) => ({
          id, name, description: genre, image: logoUrl,
        })));
  }

  async onPair(session) {
    this.handleSession(session);
  }

  async onRepair(session, device) {
    this.handleSession(session, device);
    session.setHandler('save', config => device.configure(config));
  }

  handleSession(session, device) {
    session.setHandler('speakers', async () => this.homey.app.listSpeakers());
    session.setHandler('init', async () => ({
      stations: await Promise.all([...this.homey.app.stations.values()].map(async ({ id, name, genre }) => {
        const logo = await fs.readFile(path.join(__dirname, '../../assets/thumbs', `${id}.jpg`), 'base64');
        const icon = `/stations/${id}.svg`; // relative to the assets of this driver
        return {
          id,
          name,
          genre,
          logo: `data:image/jpeg;base64,${logo}`,
          icon: existsSync(path.join(__dirname, 'assets', icon)) ? icon : null,
        };
      })),
      speakers: this.homey.app.listSpeakers(),
      current: device && device.getConfig(),
    }));
  }

}

module.exports = RadioDriver;
