import test from 'node:test';
import assert from 'node:assert/strict';
import { readLayout } from '../src/wire/config.js';
import {
  circuitBoard, circuitSnapshot, pumpCircuit,
} from '../src/floor/power.js';
import { EdgeStore } from '../src/store/database.js';
import { ExhibitEdge } from '../src/edge/service.js';
import { DeviceSpool } from '../src/node/spool.js';
import { VirtualPlayback } from '../src/node/playback.js';
import {
  device, httpRig, layoutData, observer, operator, rig, staffAction, supervisor,
} from './site-support.js';

const code = value => ({ code: value });

// A tight shared-loop venue: two sample pods plus optional extra pods, with
// explicit per-program startup profiles.
function powerLayout({ capacityW = 2000, fairnessMs = 60_000, maxJumpCount = 2, extraZones = [] } = {}) {
  const layout = layoutData();
  layout.circuits = [{
    id: 'loop', name: '共享回路', capacityW, baseLoadW: 0, fairnessMs, maxJumpCount,
  }];
  layout.programs = [
    { id: 'big', startPowerW: 1500, startupMaxMs: 5000, runPowerW: 150 },
    { id: 'small', startPowerW: 400, startupMaxMs: 1500, runPowerW: 50 },
    { id: 'tiny', startPowerW: 200, startupMaxMs: 1000, runPowerW: 20 },
    { id: 'warm', startPowerW: 1600, startupMaxMs: 4000, runPowerW: 100 },
    { id: 'warm700', startPowerW: 700, startupMaxMs: 4000, runPowerW: 100 },
    { id: 'steady1200', startPowerW: 300, startupMaxMs: 1000, runPowerW: 1200 },
    { id: 'coral', startPowerW: 1200, startupMaxMs: 6000, runPowerW: 120 },
  ];
  for (const zone of layout.zones) {
    zone.circuit = 'loop';
  }
  for (const [id, name] of extraZones) {
    layout.zones.push({
      id, name, capacity: 4, freshMs: 2500, startTimeoutMs: 4000, stopTimeoutMs: 6000,
      retryMs: 250, maxRunMs: 1800000, requiresEmptyMaintenanceRelease: false, circuit: 'loop',
      devices: [
        { id: `${id}-panel`, role: 'controller' },
        { id: `${id}-count`, role: 'occupancy' },
        { id: `${id}-door`, role: 'guard' },
      ],
    });
  }
  return layout;
}

function beginProgram(h, zone, program, options = {}) {
  const { guests = 2, durationMs = 60_000, key, deadlineAt, maxWaitMs } = options;
  const body = { program, guests, durationMs };
  if (deadlineAt !== undefined) {
    body.latestStartAt = deadlineAt;
  }
  if (maxWaitMs !== undefined) {
    body.maxWaitMs = maxWaitMs;
  }
  return h.edge.begin(operator, zone, key ?? h.nextKey(), body).value;
}

function ackStart(h, panelId, command) {
  return h.frame(panelId, { commandId: command.id, result: 'applied' }, { kind: 'ack' });
}

function runningFrame(h, panelId, command, power) {
  const data = { mode: 'running', commandId: command.id };
  if (power) {
    data.power = power;
  }
  return h.frame(panelId, data);
}

function confirmStart(h, panelId, session, power) {
  const command = h.poll(panelId);
  assert.equal(command.id, session.commandId);
  ackStart(h, panelId, command);
  runningFrame(h, panelId, command, power);
  return command;
}

function board(h, principal = observer) {
  return h.edge.circuits(principal).circuits[0];
}

test('layout accepts shared circuits and per-program power profiles and rejects dangling circuits', () => {
  const layout = readLayout(powerLayout());
  assert.equal(layout.circuits.get('loop').capacityW, 2000);
  assert.equal(layout.programs.get('big').startPowerW, 1500);
  assert.equal(layout.zones.get('reef').circuit, 'loop');
  const asMap = powerLayout();
  asMap.circuits = { main: { capacityW: 1200 } };
  asMap.programs = { coral: { startPowerW: 900, startupMaxMs: 3000 } };
  for (const zone of asMap.zones) {
    zone.circuit = 'main';
  }
  const mapped = readLayout(asMap);
  assert.equal(mapped.circuits.get('main').capacityW, 1200);
  assert.equal(mapped.programs.get('coral').startupMaxMs, 3000);
  const dangling = powerLayout();
  dangling.zones[0].circuit = 'missing';
  assert.throws(() => readLayout(dangling), /unknown circuit missing/);
  const badCapacity = powerLayout();
  badCapacity.circuits[0].capacityW = 0;
  assert.throws(() => readLayout(badCapacity), code('invalid_input'));
  // Layouts without any electrical configuration keep the legacy immediate path.
  const legacy = layoutData();
  const legacyLayout = readLayout(legacy);
  assert.equal(legacyLayout.circuits.size, 1); // sample now ships a circuit; strip it below
  const bare = layoutData();
  delete bare.circuits;
  for (const zone of bare.zones) {
    delete zone.circuit;
  }
  const bareLayout = readLayout(bare);
  assert.equal(bareLayout.circuits.size, 0);
  assert.equal(bareLayout.zones.get('reef').circuit, null);
});

test('a group that does not fit the shared budget parks as waiting and is granted after startup evidence releases peak', t => {
  const h = rig(t, { mutableLayout: powerLayout() });
  h.fresh('reef', 2);
  h.fresh('village', 3);

  const warm = beginProgram(h, 'reef', 'warm', { guests: 2 });
  assert.equal(warm.phase, 'starting');
  assert.equal(warm.startup.state, 'window');
  // The queued-but-not-fetched start already reserves its peak commitment.
  let view = board(h);
  assert.equal(view.power.usedW, 1600);
  assert.equal(view.power.availableW, 400);

  const big = beginProgram(h, 'village', 'big', { guests: 3 });
  assert.equal(big.phase, 'waiting');
  assert.equal(big.startup.state, 'waiting');
  assert.equal(big.commandId, null);
  view = board(h);
  assert.equal(view.power.usedW, 1600);
  assert.equal(view.waiting.length, 1);
  assert.deepEqual([view.waiting[0].sessionId, view.waiting[0].zoneId], [big.id, 'village']);
  assert.equal(view.waiting[0].ready, true);
  assert.equal(view.waiting[0].queuePosition, 1);
  assert.equal(view.waiting[0].isHead, true);
  assert.equal(view.waiting[0].fitsNow, false);
  assert.equal(view.waiting[0].startPowerW, 1500);
  assert.deepEqual(view.waiting[0].reasons, []);

  // The warm pod confirms and reports the measured phase settling to steady.
  const warmCommand = confirmStart(h, 'reef-panel', warm, { phase: 'steady', watts: 100 });
  assert.equal(h.edge.session(observer, warm.id).phase, 'running');
  assert.equal(h.edge.session(observer, warm.id).startup.state, 'running');
  assert.equal(h.edge.session(observer, warm.id).startup.startupPhase, 'steady');

  // The freed peak window is immediately granted to the waiting big group,
  // inside the same report transaction that carried the release evidence.
  const grantedBig = h.edge.session(observer, big.id);
  assert.equal(grantedBig.phase, 'starting');
  assert.ok(grantedBig.commandId);
  assert.equal(grantedBig.startup.state, 'window');
  assert.equal(grantedBig.startup.dispatched, false);

  view = board(h);
  assert.equal(view.power.startupW, 1500);
  assert.equal(view.power.steadyW, 100);
  assert.equal(view.power.usedW, 1600);
  assert.equal(view.waiting.length, 0);
  assert.ok(view.zones.find(z => z.id === 'village').currentSession.command.id === grantedBig.commandId);
  assert.equal(warmCommand.action, 'start');
});

test('a delivered start with no report across a restart stays unknown and keeps its power commitment', t => {
  const h = rig(t, { disk: true, mutableLayout: powerLayout() });
  h.fresh('reef', 2);
  h.fresh('village', 2);

  const reef = beginProgram(h, 'reef', 'big');
  const command = h.poll('reef-panel');
  assert.equal(command.id, reef.commandId);
  assert.equal(h.edge.session(observer, reef.id).startup.state, 'unknown');

  // Gateway restart after the controller fetched the command and before any
  // ack/power report returns.
  h.reopen();

  const recovered = h.edge.session(observer, reef.id);
  assert.equal(recovered.phase, 'starting');
  assert.equal(recovered.command.status, 'delivered');
  assert.equal(recovered.command.firstDeliveredAt, h.now);
  assert.equal(recovered.startup.state, 'unknown');
  assert.equal(recovered.startup.label, '启动结果未明');
  assert.equal(recovered.startup.dispatched, true);

  const view = board(h);
  // No telemetry measured yet, but the fetched command is a live commitment.
  assert.equal(view.power.usedW, 1500);
  assert.equal(view.power.availableW, 500);

  // A second big startup cannot be admitted on top of the unknown commitment.
  const second = beginProgram(h, 'village', 'big');
  assert.equal(second.phase, 'waiting');
  assert.equal(second.startup.state, 'waiting');
  assert.equal(board(h).power.usedW, 1500);

  // Recovery evidence resolves the unknown group and releases its peak.
  ackStart(h, 'reef-panel', command);
  runningFrame(h, 'reef-panel', command, { phase: 'steady', watts: 150 });
  const resolved = h.edge.session(observer, reef.id);
  assert.equal(resolved.phase, 'running');
  assert.equal(resolved.startup.state, 'running');
  h.edge.tick();
  const secondGranted = h.edge.session(observer, second.id);
  assert.equal(secondGranted.phase, 'starting');
});

test('the circuit board distinguishes waiting, window, confirmed and unknown groups after recovery', t => {
  const layout = powerLayout({
    capacityW: 2000,
    extraZones: [['lane', '等候舱'], ['dock', '窗舱']],
  });
  const h = rig(t, { disk: true, mutableLayout: layout });
  h.fresh('reef', 2);
  h.fresh('village', 2);
  h.fresh('lane', 2);
  h.fresh('dock', 2);

  // reef: confirmed open and past its startup peak (steady measured load).
  const reef = beginProgram(h, 'reef', 'big');
  confirmStart(h, 'reef-panel', reef, { phase: 'steady', watts: 150 });

  // village: command fetched but outcome unconfirmed (the restart-gap shape).
  const village = beginProgram(h, 'village', 'warm');
  const villageCommand = h.poll('village-panel');
  assert.equal(villageCommand.id, village.commandId);

  // dock: a small window granted but the controller has not fetched it yet.
  const dock = beginProgram(h, 'dock', 'tiny');
  assert.equal(dock.phase, 'starting');

  // lane: cannot fit the remaining budget and is still queued.
  const lane = beginProgram(h, 'lane', 'big');
  assert.equal(lane.phase, 'waiting');

  h.reopen();
  const view = board(h);
  const stateByZone = Object.fromEntries(
    view.zones.map(zone => [zone.id, zone.currentSession?.startup.state]),
  );
  assert.equal(stateByZone.reef, 'running');
  assert.equal(stateByZone.village, 'unknown');
  assert.equal(stateByZone.dock, 'window');
  assert.equal(stateByZone.lane, 'waiting');
  const labels = Object.fromEntries(
    view.zones.map(zone => [zone.id, zone.currentSession?.startup.label]),
  );
  assert.equal(labels.reef, '确已开场');
  assert.equal(labels.village, '启动结果未明');
  assert.equal(labels.dock, '已有启动窗口');
  assert.equal(labels.lane, '尚在等候');

  // Commitments: reef steady 150 + village peak 1600 (delivered) + dock peak 200 (queued).
  assert.equal(view.power.usedW, 1950);
  assert.equal(view.power.availableW, 50);
  assert.deepEqual(view.waiting.map(item => item.sessionId), [lane.id]);
});

test('a small short program may jump a blocked big head, but the oldest head is protected after the jump limit', t => {
  const layout = powerLayout({ capacityW: 2000, fairnessMs: 60_000, maxJumpCount: 1,
    extraZones: [['ware', '预热舱'], ['dock', '短开舱']] });
  const h = rig(t, { mutableLayout: layout });
  h.fresh('reef', 2);
  h.fresh('village', 2);
  h.fresh('ware', 1);
  h.fresh('dock', 2);

  // A transient 1600W startup occupies the loop.
  const blocker = beginProgram(h, 'ware', 'warm', { guests: 1 });
  const blockerCommand = h.poll('ware-panel');
  ackStart(h, 'ware-panel', blockerCommand);
  runningFrame(h, 'ware-panel', blockerCommand, { phase: 'startup', watts: 1600 });
  assert.equal(h.edge.session(observer, blocker.id).startup.startupPhase, 'startup');

  // Big oldest group cannot fit yet.
  const big = beginProgram(h, 'reef', 'big');
  assert.equal(big.phase, 'waiting');

  // A short small program still fits and opens ahead of the big head.
  const small = beginProgram(h, 'village', 'small');
  assert.equal(small.phase, 'starting');
  const bigAfterJump = h.edge.session(observer, big.id);
  assert.equal(bigAfterJump.jumpCount, 1);
  const jumpEvents = h.edge.events(observer, { after: 0, limit: 50, kind: 'session_queue_jumped' }).events;
  assert.equal(jumpEvents.at(-1).data.jumpedBy, small.id);

  // The next small group is refused as a jump: the protected oldest keeps priority.
  const next = beginProgram(h, 'dock', 'tiny');
  assert.equal(next.phase, 'waiting');
  assert.equal(next.startup.state, 'waiting');
  assert.equal(h.edge.session(observer, big.id).jumpCount, 1);
  assert.deepEqual(board(h).waiting.map(item => item.sessionId).sort(), [big.id, next.id].sort());
  const protectedHead = board(h).waiting.find(item => item.sessionId === big.id);
  assert.equal(protectedHead.protected, true);

  // The blocker's startup ends early on measured steady evidence; the big head
  // gets the freed window before any newer queued group.
  runningFrame(h, 'ware-panel', blockerCommand, { phase: 'steady', watts: 100 });
  const bigGranted = h.edge.session(observer, big.id);
  assert.equal(bigGranted.phase, 'starting');
  assert.ok(bigGranted.commandId);
  assert.equal(h.edge.session(observer, next.id).phase, 'waiting');
});

test('deadlines expire waiting groups and deadline order drives the jump scan', t => {
  const layout = powerLayout({ capacityW: 2000, fairnessMs: 1_000_000, maxJumpCount: 10,
    extraZones: [['slam', '持续舱'], ['ware', '预热舱'], ['dock', '早截止舱'], ['lane', '晚截止舱']] });
  const h = rig(t, { mutableLayout: layout });
  for (const zone of ['reef', 'village', 'slam', 'ware', 'dock', 'lane']) {
    h.fresh(zone, 2);
  }

  // A persistent 1200W running load plus a 700W transient startup.
  const steady = beginProgram(h, 'slam', 'steady1200');
  const steadyCommand = confirmStart(h, 'slam-panel', steady, { phase: 'steady', watts: 1200 });
  assert.equal(steadyCommand.action, 'start');
  const warm = beginProgram(h, 'ware', 'warm700');
  const warmCommand = confirmStart(h, 'ware-panel', warm, { phase: 'startup', watts: 700 });

  // Head big group with a short latest-start deadline.
  const urgent = beginProgram(h, 'reef', 'big', { maxWaitMs: 1_000 });
  assert.equal(urgent.phase, 'waiting');
  h.advance(1_001);
  h.edge.tick();
  const expired = h.edge.session(observer, urgent.id);
  assert.equal(expired.phase, 'ended');
  assert.equal(expired.outcome, 'cancelled_before_delivery');
  assert.equal(h.edge.zone(observer, 'reef').currentSession, null);

  // Stage two waiting small groups with different deadlines while the big head
  // (village) is blocked by the remaining load.
  const head = beginProgram(h, 'village', 'big');
  assert.equal(head.phase, 'waiting');
  const sooner = beginProgram(h, 'dock', 'small', { maxWaitMs: 5_000 });
  const later = beginProgram(h, 'lane', 'tiny', { maxWaitMs: 50_000 });
  assert.equal(sooner.phase, 'waiting');
  assert.equal(later.phase, 'waiting');

  // Partial release: the warm startup settles to 100W. The big head still
  // cannot fit, but both small jobs can; the earlier deadline is granted first.
  h.advance(0);
  runningFrame(h, 'ware-panel', warmCommand, { phase: 'steady', watts: 100 });

  const starting = h.edge.events(observer, { after: 0, limit: 100, kind: 'session_starting' }).events;
  const queueGrants = starting.map(event => event.data.session)
    .filter(id => id === sooner.id || id === later.id);
  assert.deepEqual(queueGrants, [sooner.id, later.id]);
  assert.equal(h.edge.session(observer, head.id).phase, 'waiting');
  assert.equal(h.edge.session(observer, sooner.id).phase, 'starting');
  assert.equal(h.edge.session(observer, later.id).phase, 'starting');
});

test('the configured startup ceiling releases peak reservation without program duration estimates', t => {
  const ceilingLayout = powerLayout({ capacityW: 2000 });
  // Keep sensor freshness wider than the simulated startup window advance so
  // the test isolates the power-ceiling release rather than stale signals.
  for (const zone of ceilingLayout.zones) {
    zone.freshMs = 300_000;
  }
  const h = rig(t, { mutableLayout: ceilingLayout });
  h.fresh('reef', 2);
  h.fresh('village', 2);
  // big profile startupMaxMs is 5000; no power-phase telemetry is ever sent.
  const big = beginProgram(h, 'reef', 'big');
  h.poll('reef-panel');
  // Confirm physical running with a plain mode frame (no power feedback).
  const command = h.edge.session(observer, big.id).command;
  ackStart(h, 'reef-panel', { id: command.id });
  runningFrame(h, 'reef-panel', { id: command.id });
  assert.equal(h.edge.session(observer, big.id).phase, 'running');
  assert.equal(board(h).power.startupW, 1500);
  h.advance(4_999);
  h.edge.tick();
  assert.equal(board(h).power.startupW, 1500);
  h.advance(1); // reaches beginAt + 5000
  h.edge.tick();
  const view = board(h);
  assert.equal(view.power.startupW, 0);
  assert.equal(view.power.steadyW, 150);
  // Sensor freshness windows have elapsed; re-establish the village evidence.
  h.fresh('village', 2);
  // The waiting village small group now fits and is granted by its begin.
  const small = beginProgram(h, 'village', 'small');
  assert.equal(small.phase, 'starting');
});

test('stopping a waiting group cancels it before any delivery and frees the queue', t => {
  const h = rig(t, { mutableLayout: powerLayout({ capacityW: 2000,
    extraZones: [['ware', '预热舱']] }) });
  h.fresh('reef', 2);
  h.fresh('village', 2);
  h.fresh('ware', 1);
  const blocker = beginProgram(h, 'ware', 'warm', { guests: 1 });
  confirmStart(h, 'ware-panel', blocker, { phase: 'startup', watts: 1600 });
  const waiting = beginProgram(h, 'reef', 'big');
  assert.equal(waiting.phase, 'waiting');
  const stopped = h.edge.end(operator, waiting.id, h.nextKey(), staffAction).value;
  assert.equal(stopped.phase, 'ended');
  assert.equal(stopped.outcome, 'cancelled_before_delivery');
  assert.equal(stopped.stop.reason, staffAction.reason);
  assert.equal(h.edge.zone(observer, 'reef').currentSession, null);
  assert.equal(board(h).waiting.length, 0);
  // A small group on the other pod can still use the remaining budget.
  const small = beginProgram(h, 'village', 'small');
  assert.equal(small.phase, 'starting');
});

test('circuit board is available over HTTP to staff and hidden from device tokens', async t => {
  const h = rig(t, { mutableLayout: powerLayout() });
  h.fresh('reef', 2);
  beginProgram(h, 'reef', 'big');
  const { call } = await httpRig(t, h);
  const ok = await call('/v1/circuits', { actor: 'observer' });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.circuits[0].id, 'loop');
  assert.equal(ok.data.circuits[0].power.capacityW, 2000);
  const one = await call('/v1/circuits/loop', { actor: 'operator' });
  assert.equal(one.status, 200);
  assert.equal(one.data.waiting.length, 0);
  const forbidden = await call('/v1/circuits', { actor: 'reef-panel' });
  assert.equal(forbidden.status, 403);
  const missing = await call('/v1/circuits/nope', { actor: 'supervisor' });
  assert.equal(missing.status, 404);
});

test('the virtual controller synthesizes and settles measured power phases from the command profile', t => {
  const box = new DeviceSpool(':memory:', { id: 'reef-panel', role: 'controller' });
  t.after(() => box.close());
  box.bind({ generation: 1, boot: 'boot' });
  const player = new VirtualPlayback(box);
  const applied = player.apply({
    id: 'cmd-power', session: 'session-1', generation: 1, ordinal: 1,
    action: 'start', expiresAt: 9_999_999, attempt: 1,
    program: 'big', durationMs: 60_000,
    startPowerW: 1500, startupMaxMs: 4_000, runPowerW: 150,
  }, { observedAt: 1_000, latestServerTime: 1_000 });
  assert.equal(applied.status, 'applied');
  let frames = box.pending(64).frames;
  const startupSample = frames.find(frame => frame.kind === 'sample');
  assert.deepEqual(startupSample.data.power, { phase: 'startup', watts: 1500 });
  // After the startup window the watchdog advances the measured phase.
  player.watchdog(5_000);
  const observed = player.observe(5_000);
  assert.deepEqual(observed.data.power, { phase: 'steady', watts: 150 });
  frames = box.pending(64).frames;
  const lastSample = frames.at(-1);
  assert.equal(lastSample.data.mode, 'running');
  assert.deepEqual(lastSample.data.power, { phase: 'steady', watts: 150 });
});

test('waiting groups are deferred by unsafe signals and granted after conditions restore', t => {
  const layout = powerLayout({ capacityW: 2000, extraZones: [['ware', '预热舱']] });
  const h = rig(t, { mutableLayout: layout });
  h.fresh('reef', 2);
  h.fresh('ware', 1);
  const blocker = beginProgram(h, 'ware', 'warm', { guests: 1 });
  const blockerStart = confirmStart(h, 'ware-panel', blocker, { phase: 'startup', watts: 1600 });

  const waiting = beginProgram(h, 'reef', 'big');
  assert.equal(waiting.phase, 'waiting');

  // A door opening while queued only defers the group; it must not be cancelled.
  h.frame('reef-door', { closed: false });
  assert.equal(h.edge.session(observer, waiting.id).phase, 'waiting');
  let view = board(h);
  assert.equal(view.waiting[0].ready, false);
  assert.ok(view.waiting[0].reasons.includes('guard_open'));

  // Door closes again; readiness returns, but the blocker still holds the peak.
  h.frame('reef-door', { closed: true });
  assert.equal(h.edge.session(observer, waiting.id).phase, 'waiting');
  view = board(h);
  assert.equal(view.waiting[0].ready, true);

  // The blocker reports steady power; the queue head is granted in that pass.
  runningFrame(h, 'ware-panel', blockerStart, { phase: 'steady', watts: 100 });
  assert.equal(h.edge.session(observer, waiting.id).phase, 'starting');
});

test('the shipped sample layout starts both pods immediately under its generous shared circuit', t => {
  const h = rig(t); // default samples/layout.json now declares the tour-loop circuit
  assert.equal(h.layout.circuits.get('tour-loop').capacityW, 5000);
  h.fresh('reef', 2);
  h.fresh('village', 5);
  const reef = h.begin('reef', 2, 5_000, 'reef-booking');
  const village = h.begin('village', 5, 5_000, 'village-booking');
  assert.equal(reef.phase, 'starting');
  assert.equal(village.phase, 'starting');
  const view = h.edge.circuits(observer).circuits[0];
  assert.equal(view.id, 'tour-loop');
  // Two queued coral starts reserve 1200W each before any telemetry.
  assert.equal(view.power.usedW, 2400);
  assert.equal(view.power.availableW, 2600);
  assert.equal(view.waiting.length, 0);
});

test('scheduler pass is a no-op for layouts without circuits and snapshots stay consistent', t => {
  const layout = readLayout(layoutData());
  // The shipped sample now defines a circuit; build a stripped layout explicitly.
  const stripped = layoutData();
  delete stripped.circuits;
  for (const zone of stripped.zones) {
    delete zone.circuit;
  }
  const strippedLayout = readLayout(stripped);
  const store = new EdgeStore(':memory:', strippedLayout.fingerprint);
  t.after(() => store.close());
  const edge = new ExhibitEdge(strippedLayout, store, () => 100_000);
  store.write(tx => {
    const result = pumpCircuit(tx, strippedLayout, 'anything', 100_000);
    assert.deepEqual(result.granted, []);
    const snapshot = circuitSnapshot(tx, strippedLayout, {
      id: 'x', capacityW: 1, baseLoadW: 0, fairnessMs: 1, maxJumpCount: 0,
    }, 100_000);
    assert.equal(snapshot.usedW, 0);
    assert.equal(circuitBoard(tx, strippedLayout, {
      id: 'x', name: 'x', capacityW: 1, baseLoadW: 0, fairnessMs: 1, maxJumpCount: 0,
    }, 100_000).power.availableW, 1);
    return edge;
  });
});
