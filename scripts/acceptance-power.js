import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHttpServer } from '../src/edge/http.js';
import { ExhibitEdge } from '../src/edge/service.js';
import { DeviceSpool } from '../src/node/spool.js';
import { Uplink } from '../src/node/uplink.js';
import { VirtualPlayback } from '../src/node/playback.js';
import { EdgeStore } from '../src/store/database.js';
import { readCredentials, readLayout } from '../src/wire/config.js';

// Shared-circuit acceptance: three pods on one 2000W loop.
//  warm  -> 1600W transient startup (the window blocker)
//  big   -> 1500W startup that must queue, then waits through a restart gap
//  small ->  400W short startup allowed to jump the big head
const layout = readLayout({
  venue: '共享电力验收场',
  futureSkewMs: 40,
  historyMs: 90_000,
  circuits: [{
    id: 'loop', name: '临时展区共享回路', capacityW: 2000, baseLoadW: 0,
    fairnessMs: 60_000, maxJumpCount: 2,
  }],
  programs: [
    { id: 'warm-show', startPowerW: 1600, startupMaxMs: 4000, runPowerW: 100 },
    { id: 'big-show', startPowerW: 1500, startupMaxMs: 5000, runPowerW: 150 },
    { id: 'small-show', startPowerW: 400, startupMaxMs: 1500, runPowerW: 50 },
  ],
  zones: ['warm', 'big', 'small'].map((id, index) => ({
    id,
    name: `${id}舱`,
    capacity: 4,
    freshMs: 300_000,
    startTimeoutMs: 4000,
    stopTimeoutMs: 6000,
    retryMs: 250,
    maxRunMs: 1_800_000,
    requiresEmptyMaintenanceRelease: false,
    circuit: 'loop',
    devices: [
      { id: `${id}-panel`, role: 'controller' },
      { id: `${id}-count`, role: 'occupancy' },
      { id: `${id}-door`, role: 'guard' },
    ],
  })),
});

const temp = await mkdtemp(join(tmpdir(), 'exhibit-power-acceptance-'));
const secret = () => randomBytes(25).toString('base64url');
const supervisor = { id: 'venue-lead', role: 'supervisor', token: secret() };
const credentials = {
  operators: [supervisor],
  devices: Object.fromEntries([...layout.devices.keys()].map(id => [id, secret()])),
};
let store;
let server;
let origin;
let request = 0;
let now = 10_000_000;
const spools = new Map();
const players = new Map();

async function closeServer() {
  if (server?.listening) {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
  if (store) {
    store.close();
    store = null;
  }
}

async function openServer() {
  store = new EdgeStore(join(temp, 'venue.sqlite'), layout.fingerprint);
  const edge = new ExhibitEdge(layout, store, () => now);
  edge.tick();
  server = createHttpServer(edge, readCredentials(credentials, layout));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
}

async function operator(path, body) {
  const response = await fetch(origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      authorization: `Bearer ${supervisor.token}`,
      'content-type': 'application/json',
      'idempotency-key': `power-floor-${++request}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  return data;
}

function link(id) {
  return new Uplink(origin, spools.get(id), credentials.devices[id]);
}

async function pairAll() {
  for (const id of layout.devices.keys()) {
    const device = layout.devices.get(id);
    const assigned = (await operator(`/v1/devices/${id}/pair`, {
      expectedGeneration: 0, boot: 'first-power-on',
    })).value;
    const spool = new DeviceSpool(join(temp, `${id}.sqlite`), device);
    spool.bind({ generation: assigned.generation, boot: assigned.boot });
    spools.set(id, spool);
    if (device.role === 'controller') {
      players.set(id, new VirtualPlayback(spool));
    }
  }
}

async function sample(id, data) {
  spools.get(id).sample(now, data);
  const sent = await link(id).flush();
  assert.equal(sent.confirmed, 1, JSON.stringify(sent));
}

async function freshZone(zone) {
  await sample(`${zone}-count`, { count: 2 });
  await sample(`${zone}-door`, { closed: true });
  const result = await link(`${zone}-panel`).controlOnce(players.get(`${zone}-panel`), () => now);
  assert.equal(result.status, 'observed', JSON.stringify(result));
}

async function circuitBoard() {
  return (await operator('/v1/circuits')).circuits[0];
}

function session(id) {
  return operator(`/v1/sessions/${id}`);
}

try {
  await openServer();
  await pairAll();
  for (const zone of ['warm', 'big', 'small']) {
    await freshZone(zone);
  }

  // 1. Warm pod opens and holds its 1600W startup peak.
  const warm = (await operator('/v1/zones/warm/sessions', {
    program: 'warm-show', guests: 2, durationMs: 120_000,
  })).value;
  assert.equal(warm.phase, 'starting');
  const warmCtl = await link('warm-panel').controlOnce(players.get('warm-panel'), () => now);
  assert.equal(warmCtl.status, 'applied', JSON.stringify(warmCtl));
  assert.equal((await session(warm.id)).phase, 'running');
  let board = await circuitBoard();
  assert.equal(board.power.usedW, 1600);
  assert.equal(board.power.availableW, 400);

  // 2. The 1500W big group cannot fit and parks as 尚在等候.
  const big = (await operator('/v1/zones/big/sessions', {
    program: 'big-show', guests: 2, durationMs: 120_000, maxWaitMs: 120_000,
  })).value;
  assert.equal(big.phase, 'waiting');
  assert.equal(big.startup.state, 'waiting');
  assert.equal(big.commandId, null);
  board = await circuitBoard();
  assert.equal(board.waiting.length, 1);
  assert.equal(board.waiting[0].sessionId, big.id);

  // 3. The 400W short program fits exactly and jumps the big head.
  const small = (await operator('/v1/zones/small/sessions', {
    program: 'small-show', guests: 2, durationMs: 60_000, latestStartAt: now + 60_000,
  })).value;
  assert.equal(small.phase, 'starting');
  assert.equal((await session(big.id)).jumpCount, 1);
  const smallCtl = await link('small-panel').controlOnce(players.get('small-panel'), () => now);
  assert.equal(smallCtl.status, 'applied', JSON.stringify(smallCtl));
  assert.equal((await session(small.id)).phase, 'running');
  board = await circuitBoard();
  assert.equal(board.power.usedW, 2000);
  const jumpedEvents = await operator('/v1/events?kind=session_queue_jumped&limit=20');
  assert.ok(jumpedEvents.events.some(event =>
    event.data.session === big.id && event.data.jumpedBy === small.id));

  // 4. Measured steady phases release startup peaks early (not program duration).
  now += 1_500; // small startup window elapses; its watchdog reports steady 50W
  let smallSettle = await link('small-panel').controlOnce(players.get('small-panel'), () => now);
  assert.equal(smallSettle.status, 'observed', JSON.stringify(smallSettle));
  board = await circuitBoard();
  assert.equal(board.power.usedW, 1650); // warm 1600 startup + small 50 steady
  assert.equal((await session(big.id)).phase, 'waiting');

  now += 4_000; // warm startup window elapses; steady 100W evidence is sent
  let warmSettle = await link('warm-panel').controlOnce(players.get('warm-panel'), () => now);
  assert.equal(warmSettle.status, 'observed', JSON.stringify(warmSettle));
  board = await circuitBoard();
  // The steady evidence releases warm's 1600W peak; the same scheduler pass
  // grants the waiting 1500W big group, so committed load is 100 + 50 + 1500.
  assert.equal(board.power.usedW, 1650);
  assert.equal(board.power.startupW, 1500);
  assert.equal(board.power.steadyW, 150);
  // The release transaction grants the big group its window.
  const bigGranted = await session(big.id);
  assert.equal(bigGranted.phase, 'starting');
  assert.equal(bigGranted.startup.state, 'window');

  // 5. The big controller fetches the start command...
  const bigSpool = spools.get('big-panel');
  const binding = bigSpool.status().binding;
  const polled = await link('big-panel').send('poll', binding);
  assert.ok(polled.command && polled.command.action === 'start');
  assert.equal(polled.command.startPowerW, 1500);
  const bigCommand = polled.command;
  assert.equal((await session(big.id)).startup.state, 'unknown');

  // ...and the gateway restarts before the ack/power report returns.
  await closeServer();
  await openServer();

  const recoveredBig = await session(big.id);
  assert.equal(recoveredBig.phase, 'starting');
  assert.equal(recoveredBig.command.status, 'delivered');
  assert.equal(recoveredBig.startup.state, 'unknown');
  assert.equal(recoveredBig.startup.label, '启动结果未明');
  board = await circuitBoard();
  const stateByZone = Object.fromEntries(board.zones.map(zone => [zone.id, zone.currentSession?.startup.state]));
  assert.equal(stateByZone.warm, 'running');
  assert.equal(stateByZone.small, 'running');
  assert.equal(stateByZone.big, 'unknown');
  // The fetched-but-unreported big command still commits its 1500W peak.
  assert.equal(board.power.usedW, 1650);
  assert.equal(board.power.availableW, 350);

  // 6. The controller applies the fetched command after recovery and uploads
  //    the ack plus measured startup phase; the gateway reconciles to open.
  const applied = players.get('big-panel').apply(bigCommand, {
    observedAt: now,
    latestServerTime: polled.now,
  });
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  const flushed = await link('big-panel').flush();
  assert.equal(flushed.confirmed, 2, JSON.stringify(flushed));
  const bigRunning = await session(big.id);
  assert.equal(bigRunning.phase, 'running');
  assert.equal(bigRunning.startup.state, 'running');
  assert.equal(bigRunning.startup.startupPhase, 'startup');
  board = await circuitBoard();
  assert.equal(board.power.usedW, 1650); // 150 steady pods + 1500 big startup

  // 7. Big startup phase settles on measured evidence and frees the peak.
  now += 5_000;
  const bigSettle = await link('big-panel').controlOnce(players.get('big-panel'), () => now);
  assert.equal(bigSettle.status, 'observed', JSON.stringify(bigSettle));
  board = await circuitBoard();
  assert.equal(board.power.startupW, 0);
  assert.equal(board.power.steadyW, 300); // 100 + 50 + 150
  assert.equal(board.power.usedW, 300);

  const events = await operator('/v1/events?limit=200');
  const kinds = new Set(events.events.map(event => event.kind));
  for (const kind of ['session_requested', 'session_waiting', 'session_queue_jumped',
    'session_starting', 'command_delivered', 'command_acknowledged', 'session_running']) {
    assert.ok(kinds.has(kind), `missing event kind ${kind}`);
  }

  console.log(JSON.stringify({
    circuit: board.id,
    capacityW: board.capacityW,
    finalUsedW: board.power.usedW,
    states: stateByZone,
    recoveredBigState: recoveredBig.startup.state,
    finalBigState: bigRunning.startup.state,
    jumpCount: (await session(big.id)).jumpCount,
    observedEvents: events.events.length,
    result: 'shared-power-acceptance-ok',
  }));
} finally {
  await closeServer();
  for (const spool of spools.values()) {
    spool.close();
  }
  await rm(temp, { recursive: true, force: true });
}
