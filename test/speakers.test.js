'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { CastSpeaker, encode, decode } = require('../lib/cast');
const { HeosSpeaker } = require('../lib/heos');

const STATION = { name: 'Rock & Roll', url: 'https://example.com/live?a=1&b=2', logoUrl: 'https://example.com/logo.png' };
const listen = server => new Promise(resolve => {
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});

let dir;
let certificate;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radiostationspeakers-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=cast',
    '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem')], { stdio: 'ignore' });
  certificate = { key: fs.readFileSync(path.join(dir, 'key.pem')), cert: fs.readFileSync(path.join(dir, 'cert.pem')) };
});
after(() => fs.rmSync(dir, { recursive: true }));

async function fakeCast(options = {}) {
  const state = { volume: 0.3, app: null, media: null, received: [], stopped: [], sockets: new Set() };
  const server = tls.createServer(certificate, socket => {
    state.sockets.add(socket);
    let buffer = Buffer.alloc(0);
    socket.on('error', () => {});
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32BE(0)) {
        const end = 4 + buffer.readUInt32BE(0);
        const message = decode(buffer.subarray(4, end));
        buffer = buffer.subarray(end);
        const { payload } = message;
        state.received.push(message);
        const reply = body => {
          const data = encode({
            source: message.destination, destination: message.source, namespace: message.namespace, payload: { requestId: payload.requestId, ...body },
          });
          socket.write(data.subarray(0, 7)); // split on purpose
          setImmediate(() => socket.write(data.subarray(7)));
        };
        const receiver = () => reply({
          type: 'RECEIVER_STATUS',
          status: { volume: { level: state.volume }, applications: state.app ? [state.app] : [] },
        });
        const isMedia = message.namespace.endsWith('.media');
        if (payload.type === 'LAUNCH') {
          state.app = { appId: payload.appId, sessionId: 's1', transportId: 't1' };
          receiver();
        } else if (payload.type === 'SET_VOLUME') {
          state.volume = payload.volume.level;
          receiver();
        } else if (payload.type === 'STOP' && isMedia) {
          state.stopped.push(payload.mediaSessionId);
          state.media = null;
          reply({ type: 'MEDIA_STATUS', status: [] });
        } else if (payload.type === 'STOP') {
          state.app = null;
          state.media = null;
          receiver();
        } else if (payload.type === 'LOAD') {
          if (options.failLoad) {
            reply({ type: 'LOAD_FAILED' });
            continue;
          }
          state.media = payload.media;
          reply({ type: 'MEDIA_STATUS', status: [{ playerState: 'BUFFERING', media: state.media }] });
        } else if (payload.type === 'GET_STATUS' && isMedia) {
          reply({ type: 'MEDIA_STATUS', status: state.media ? [{ mediaSessionId: 7, playerState: 'PLAYING', media: state.media }] : [] });
        } else if (payload.type === 'GET_STATUS') {
          receiver();
        }
      }
    });
  });
  const port = await listen(server);
  const speaker = new CastSpeaker(() => ({ host: '127.0.0.1', port }));
  return {
    state,
    speaker,
    close: () => {
      speaker.close();
      server.close();
    },
  };
}

test('cast: long messages survive encoding', () => {
  const message = {
    source: 'a', destination: 'b', namespace: 'n', payload: { text: 'é'.repeat(20000) },
  };
  assert.deepEqual(decode(encode(message).subarray(4)), message);
});

test('cast: play, volume, stop', async () => {
  const { speaker, state, close } = await fakeCast();
  assert.deepEqual(await speaker.status(), { volume: 0.3, playing: false });
  await speaker.play(STATION);
  await speaker.setVolume(0.5);
  assert.deepEqual(await speaker.status(), {
    volume: 0.5, playing: true, url: STATION.url, title: STATION.name, image: STATION.logoUrl,
  });
  assert.equal(state.media.streamType, 'LIVE');
  assert.equal(state.sockets.size, 1, 'one connection is reused');
  await speaker.stop();
  assert.deepEqual(state.stopped, [7], 'the stream is stopped before the player closes');
  assert.equal(state.app, null);
  assert.equal((await speaker.status()).playing, false);
  close();
});

test('cast: another app on the speaker is not ours and is not stopped', async () => {
  const { speaker, state, close } = await fakeCast();
  state.app = { appId: 'SPOTIFY', sessionId: 'x', transportId: 'y' };
  assert.equal((await speaker.status()).playing, false);
  await speaker.stop();
  assert.equal(state.app.appId, 'SPOTIFY');
  close();
});

test('cast: failing station is reported', async () => {
  const { speaker, close } = await fakeCast({ failLoad: true });
  await assert.rejects(speaker.play(STATION), /LOAD_FAILED/);
  close();
});

test('cast: reconnects after a lost connection', async () => {
  const { speaker, state, close } = await fakeCast();
  await speaker.status();
  for (const socket of state.sockets) socket.destroy();
  await new Promise(resolve => {
    setTimeout(resolve, 50);
  });
  assert.equal((await speaker.status()).volume, 0.3);
  close();
});

test('cast: unreachable speaker rejects', async () => {
  await assert.rejects(new CastSpeaker(() => ({ host: '127.0.0.1', port: 1 })).status());
});

test('heos: play, volume, stop', async () => {
  const { tag } = require('../lib/heos'); // eslint-disable-line global-require
  const state = { uri: '', meta: '', transport: 'STOPPED', volume: 42 };
  const server = http.createServer(async (request, response) => {
    let xml = '';
    for await (const chunk of request) xml += chunk;
    const action = /#(\w+)"/.exec(request.headers.soapaction)[1];
    const escape = value => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
    if (action === 'SetAVTransportURI') {
      state.uri = tag(xml, 'CurrentURI');
      state.meta = tag(xml, 'CurrentURIMetaData');
    } else if (action === 'Play') state.transport = 'PLAYING';
    else if (action === 'Stop') state.transport = 'STOPPED';
    else if (action === 'SetVolume') state.volume = Number(tag(xml, 'DesiredVolume'));
    response.end(`<s:Envelope><s:Body><u:${action}Response xmlns:u="x">`
      + `<CurrentTransportState>${state.transport}</CurrentTransportState><CurrentVolume>${state.volume}</CurrentVolume>`
      + `<CurrentURI>${escape(state.uri)}</CurrentURI><CurrentURIMetaData>${escape(state.meta)}</CurrentURIMetaData>`
      + `</u:${action}Response></s:Body></s:Envelope>`);
  });
  const upnpPort = await listen(server);
  const speaker = new HeosSpeaker(() => ({ host: '127.0.0.1', upnpPort }));
  await speaker.play(STATION);
  await speaker.setVolume(0.355);
  assert.deepEqual(await speaker.status(), {
    volume: 0.36, playing: true, url: STATION.url, title: STATION.name,
  });
  await speaker.stop();
  assert.equal((await speaker.status()).playing, false);
  server.close();
  server.closeAllConnections();
});
