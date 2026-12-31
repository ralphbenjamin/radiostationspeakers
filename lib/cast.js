'use strict';

const tls = require('tls');

// Google Cast (CASTV2): JSON messages in a small protobuf envelope over TLS.
const RECEIVER = 'receiver-0';
const SENDER = 'sender-0';
const MEDIA_APP = 'CC1AD845'; // Google's Default Media Receiver
const NS_CONNECTION = 'urn:x-cast:com.google.cast.tp.connection';
const NS_HEARTBEAT = 'urn:x-cast:com.google.cast.tp.heartbeat';
const NS_RECEIVER = 'urn:x-cast:com.google.cast.receiver';
const NS_MEDIA = 'urn:x-cast:com.google.cast.media';

const HEARTBEAT_MS = 5000;
const SILENCE_MS = 16000;
const REQUEST_MS = 8000;

function varint(value) {
  const bytes = [];
  while (value > 127) {
    bytes.push((value & 127) | 128);
    value >>>= 7;
  }
  bytes.push(value);
  return Buffer.from(bytes);
}

function encode({ source, destination, namespace, payload }) {
  const text = (field, value) => {
    const data = Buffer.from(value);
    return Buffer.concat([Buffer.from([(field << 3) | 2]), varint(data.length), data]);
  };
  const body = Buffer.concat([
    Buffer.from([0x08, 0]), // protocol_version = CASTV2_1_0
    text(2, source),
    text(3, destination),
    text(4, namespace),
    Buffer.from([0x28, 0]), // payload_type = STRING
    text(6, JSON.stringify(payload)),
  ]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  return Buffer.concat([length, body]);
}

function decode(body) {
  const fields = {};
  let offset = 0;
  const readVarint = () => {
    let value = 0;
    let factor = 1;
    let byte;
    do {
      byte = body[offset++];
      value += (byte & 127) * factor;
      factor *= 128;
    } while (byte & 128);
    return value;
  };
  while (offset < body.length) {
    const key = readVarint();
    if ((key & 7) === 0) {
      fields[key >>> 3] = readVarint();
    } else if ((key & 7) === 2) {
      const length = readVarint();
      fields[key >>> 3] = body.subarray(offset, offset + length);
      offset += length;
    } else {
      throw new Error('Onbekend Cast-bericht');
    }
  }
  return {
    source: String(fields[2] || ''),
    destination: String(fields[3] || ''),
    namespace: String(fields[4] || ''),
    payload: fields[6] ? JSON.parse(String(fields[6])) : {},
  };
}

class CastSpeaker {

  // getAddress() returns the current { host, port }; the IP address can change.
  constructor(getAddress) {
    this.getAddress = getAddress;
    this.pending = new Map();
    this.requestId = 0;
  }

  async connect() {
    if (!this.connecting) {
      this.connecting = this.open().catch(error => {
        this.connecting = null;
        throw error;
      });
    }
    return this.connecting;
  }

  open() {
    const { host, port } = this.getAddress();
    return new Promise((resolve, reject) => {
      // Cast devices use self-signed certificates.
      const socket = tls.connect({ host, port: port || 8009, rejectUnauthorized: false });
      this.socket = socket;
      this.transports = new Set();
      let buffer = Buffer.alloc(0);
      let lastData = Date.now();
      let heartbeat;

      const timer = setTimeout(() => socket.destroy(new Error('Speaker reageert niet')), REQUEST_MS);

      socket.on('secureConnect', () => {
        clearTimeout(timer);
        lastData = Date.now();
        this.openTransport(RECEIVER);
        heartbeat = setInterval(() => {
          if (Date.now() - lastData > SILENCE_MS) {
            socket.destroy(new Error('Verbinding met speaker verbroken'));
          } else {
            this.send(RECEIVER, NS_HEARTBEAT, { type: 'PING' });
          }
        }, HEARTBEAT_MS);
        resolve();
      });
      socket.on('data', chunk => {
        lastData = Date.now();
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32BE(0)) {
          const end = 4 + buffer.readUInt32BE(0);
          const body = buffer.subarray(4, end);
          buffer = buffer.subarray(end);
          try {
            this.receive(decode(body));
          } catch (error) {
            socket.destroy(error);
            return;
          }
        }
      });
      let failure;
      socket.on('error', error => {
        failure = error;
      });
      socket.on('close', () => {
        clearTimeout(timer);
        clearInterval(heartbeat);
        const error = failure || new Error('Verbinding met speaker gesloten');
        if (this.socket === socket) {
          this.socket = null;
          this.connecting = null;
          for (const request of this.pending.values()) request.reject(error);
        }
        reject(error);
      });
    });
  }

  // Opens a virtual connection to the receiver or to a running app.
  openTransport(destination) {
    if (this.transports.has(destination)) return;
    this.transports.add(destination);
    this.send(destination, NS_CONNECTION, { type: 'CONNECT' });
  }

  send(destination, namespace, payload) {
    if (!this.socket) throw new Error('Geen verbinding met speaker');
    this.socket.write(encode({
      source: SENDER, destination, namespace, payload,
    }));
  }

  receive({ source, namespace, payload }) {
    if (namespace === NS_HEARTBEAT && payload.type === 'PING') {
      this.send(source, NS_HEARTBEAT, { type: 'PONG' });
    } else if (namespace === NS_CONNECTION && payload.type === 'CLOSE') {
      this.transports.delete(source);
    } else if (payload.requestId && this.pending.has(payload.requestId)) {
      this.pending.get(payload.requestId).resolve(payload);
    }
  }

  async request(destination, namespace, payload) {
    await this.connect();
    this.openTransport(destination);
    const requestId = ++this.requestId;
    const response = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Speaker reageert niet')), REQUEST_MS);
      this.pending.set(requestId, {
        resolve: value => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: error => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.send(destination, namespace, { ...payload, requestId });
    }).finally(() => this.pending.delete(requestId));
    if (/ERROR|FAILED|CANCELLED|INVALID/.test(response.type)) {
      throw new Error(`Speaker kan de zender niet afspelen (${response.type})`);
    }
    return response;
  }

  async receiver() {
    const { status = {} } = await this.request(RECEIVER, NS_RECEIVER, { type: 'GET_STATUS' });
    const app = (status.applications || []).find(({ appId }) => appId === MEDIA_APP);
    return { volume: status.volume ? status.volume.level : null, app };
  }

  async status() {
    const { volume, app } = await this.receiver();
    if (!app) return { volume, playing: false };
    const { status = [] } = await this.request(app.transportId, NS_MEDIA, { type: 'GET_STATUS' });
    const [session] = status;
    if (!session) return { volume, playing: false };
    this.media = session.media || this.media || {};
    return {
      volume,
      playing: ['PLAYING', 'BUFFERING', 'LOADING'].includes(session.playerState),
      url: this.media.contentId,
      title: this.media.metadata && this.media.metadata.title,
      image: this.media.metadata && this.media.metadata.images && this.media.metadata.images[0]
        && this.media.metadata.images[0].url,
    };
  }

  async play(station) {
    const { status } = await this.request(RECEIVER, NS_RECEIVER, { type: 'LAUNCH', appId: MEDIA_APP });
    const app = ((status && status.applications) || []).find(({ appId }) => appId === MEDIA_APP);
    if (!app) throw new Error('Speaker kan de speler niet starten');
    await this.request(app.transportId, NS_MEDIA, {
      type: 'LOAD',
      autoplay: true,
      media: {
        contentId: station.url,
        contentType: 'audio/mpeg',
        streamType: 'LIVE',
        metadata: { metadataType: 0, title: station.name, images: [{ url: station.logoUrl }] },
      },
    });
  }

  // Stops the stream before closing the player. Other controllers of this speaker, such as the
  // speaker's own device in Homey, only hear about the stream: without this they keep saying
  // the station plays.
  async stop() {
    const { app } = await this.receiver();
    if (!app) return;
    try {
      const { status = [] } = await this.request(app.transportId, NS_MEDIA, { type: 'GET_STATUS' });
      const [session] = status;
      if (session && session.mediaSessionId !== undefined) {
        await this.request(app.transportId, NS_MEDIA, { type: 'STOP', mediaSessionId: session.mediaSessionId });
      }
    } catch (error) {
      // closing the player below stops the sound anyway
    }
    await this.request(RECEIVER, NS_RECEIVER, { type: 'STOP', sessionId: app.sessionId });
  }

  async setVolume(level) {
    await this.request(RECEIVER, NS_RECEIVER, { type: 'SET_VOLUME', volume: { level } });
  }

  close() {
    if (this.socket) this.socket.destroy();
  }

}

module.exports = { CastSpeaker, encode, decode };
