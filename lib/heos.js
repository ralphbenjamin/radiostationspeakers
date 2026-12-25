'use strict';

// HEOS speakers and receivers (Denon, Marantz) are standard UPnP media renderers.
const PORT = 60006;
const REQUEST_MS = 8000;

const escapeXml = value => String(value).replace(/[<>&"']/g, char => `&#${char.charCodeAt(0)};`);

const unescapeXml = value => value
  .replace(/&#(\d+);/g, (match, code) => String.fromCodePoint(Number(code)))
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'")
  .replace(/&amp;/g, '&');

function tag(xml, name) {
  const match = new RegExp(`<(?:\\w+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:\\w+:)?${name}>`).exec(xml);
  return match ? unescapeXml(match[1]) : '';
}

function metadata({ name, url, logoUrl }) {
  return '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/"'
    + ' xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">'
    + `<item id="1" parentID="0" restricted="1"><dc:title>${escapeXml(name)}</dc:title>`
    + '<upnp:class>object.item.audioItem.audioBroadcast</upnp:class>'
    + `<upnp:albumArtURI>${escapeXml(logoUrl)}</upnp:albumArtURI>`
    + `<res protocolInfo="http-get:*:audio/mpeg:*">${escapeXml(url)}</res></item></DIDL-Lite>`;
}

class HeosSpeaker {

  constructor(getAddress) {
    this.getAddress = getAddress;
  }

  async call(service, action, args = {}) {
    const { host } = this.getAddress();
    const type = `urn:schemas-upnp-org:service:${service}:1`;
    const params = Object.entries({ InstanceID: 0, ...args })
      .map(([key, value]) => `<${key}>${escapeXml(value)}</${key}>`).join('');
    let response;
    try {
      response = await fetch(`http://${host}:${this.getAddress().upnpPort || PORT}/upnp/control/renderer_dvc/${service}`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/xml; charset="utf-8"', SOAPACTION: `"${type}#${action}"` },
        body: '<?xml version="1.0" encoding="utf-8"?>'
          + '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"'
          + ' s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">'
          + `<s:Body><u:${action} xmlns:u="${type}">${params}</u:${action}></s:Body></s:Envelope>`,
        signal: AbortSignal.timeout(REQUEST_MS),
      });
    } catch (error) {
      throw new Error('Speaker reageert niet');
    }
    const xml = await response.text();
    if (!response.ok) {
      throw new Error(`Speaker weigert de opdracht (${tag(xml, 'errorDescription') || response.status})`);
    }
    return xml;
  }

  async status() {
    const [transport, media, volume] = await Promise.all([
      this.call('AVTransport', 'GetTransportInfo'),
      this.call('AVTransport', 'GetMediaInfo'),
      this.call('RenderingControl', 'GetVolume', { Channel: 'Master' }),
    ]);
    return {
      volume: Number(tag(volume, 'CurrentVolume')) / 100,
      playing: ['PLAYING', 'TRANSITIONING'].includes(tag(transport, 'CurrentTransportState')),
      url: tag(media, 'CurrentURI'),
      title: tag(tag(media, 'CurrentURIMetaData'), 'title'),
    };
  }

  async play(station) {
    await this.call('AVTransport', 'SetAVTransportURI', {
      CurrentURI: station.url,
      CurrentURIMetaData: metadata(station),
    });
    await this.call('AVTransport', 'Play', { Speed: 1 });
  }

  async stop() {
    await this.call('AVTransport', 'Stop');
  }

  async setVolume(level) {
    await this.call('RenderingControl', 'SetVolume', { Channel: 'Master', DesiredVolume: Math.round(level * 100) });
  }

  close() {}

}

module.exports = { HeosSpeaker, tag };
