import { absent, conflict } from '../wire/values.js';
import { zoneSignals } from './devices.js';
import { admissionReasons, operationReasons } from './interlocks.js';
import { hold } from './incidents.js';
import {
  commandView, confirmsPhysicalState, createCommand, expireCommand, loadCommand,
} from '../control/outbox.js';
import {
  accountJump, commitStartGrant, describeStartup, fairnessGate, resolvePower,
} from './power.js';
import { resolveDeadline } from '../wire/protocol.js';

export function loadFloor(tx, zone) {
  return tx.get('zone', zone.id) ?? {
    current: null,
    lastSession: null,
    commandCounter: 0,
    maintenance: null,
    incident: null,
  };
}

export function saveFloor(tx, zone, state) {
  tx.put('zone', zone.id, state);
}

export function getSession(tx, id) {
  const session = tx.get('session', id);
  if (!session) {
    absent('session', id);
  }
  return session;
}

export function sessionView(tx, session, now = tx.clock(0), zone = null) {
  return {
    ...session,
    command: commandView(loadCommand(tx, session)),
    startup: describeStartup(tx, zone, session, now),
  };
}

function saveSession(tx, session) {
  tx.put('session', session.id, session);
}

function transition(tx, session, phase, now, details) {
  session.phase = phase;
  session.changedAt = now;
  saveSession(tx, session);
  tx.record(`session_${phase}`, now, {
    zone: session.zone, session: session.id, commandId: session.commandId, ...details,
  });
}

export function start(tx, layout, zone, state, input, actor, now) {
  if (input.guests > zone.capacity || input.durationMs > zone.maxRunMs) {
    conflict('session_limits', 'The requested group or duration exceeds this zone limits', {
      maxGuests: zone.capacity, maxRunMs: zone.maxRunMs,
    });
  }
  const signals = zoneSignals(tx, zone, now);
  const reasons = admissionReasons(state, signals, zone, input.guests);
  if (reasons.length) {
    conflict('admission_blocked', 'The zone is not ready for this group', { reasons });
  }
  const deadlineAt = resolveDeadline(input, now);
  if (deadlineAt !== null && deadlineAt < now) {
    conflict('start_deadline_passed', 'The latest opening time is already in the past', {
      deadlineAt, now,
    });
  }
  const id = tx.allocate('session');
  tx.record('session_requested', now, {
    zone: zone.id, session: id, actor, program: input.program, guests: input.guests, durationMs: input.durationMs,
    deadlineAt,
    supportingSamples: Object.fromEntries(Object.entries(signals).map(([role, signal]) => [
      role, { generation: signal.generation, seq: signal.sample.seq },
    ])),
  });
  const circuit = zone.circuit ? layout.circuits.get(zone.circuit) : null;
  const profile = resolvePower(layout, zone, input.program);
  const session = {
    id, zone: zone.id, ...input, actor,
    requestedAt: now, changedAt: now, startedAt: null, endedAt: null, runDueAt: null,
    commandId: null, startCommandId: null, startedBy: null, outcome: null, stop: null,
    controllerGeneration: signals.controller.generation,
    deadlineAt,
    jumpCount: 0,
    power: {
      circuit: circuit?.id ?? null,
      program: input.program,
      startPowerW: profile.startPowerW,
      startupMaxMs: profile.startupMaxMs,
      runPowerW: profile.runPowerW,
    },
    phase: 'waiting',
  };
  saveSession(tx, session);
  state.current = id;

  // Zones without a shared circuit keep the immediate issue-and-start path.
  if (!circuit) {
    const command = createCommand(tx, zone, session, 'start', signals.controller, state, now);
    session.commandId = command.id;
    session.startCommandId = command.id;
    transition(tx, session, 'starting', now, { actor });
    return sessionView(tx, session, now, zone);
  }

  // Shared circuit: the fairness gate protects the longest-waiting head from
  // endless jumping; then the capacity budget decides whether the window can
  // be granted right now. Otherwise the group parks in the circuit queue and
  // the scheduler grants it when committed startup peaks release.
  const gate = fairnessGate(tx, layout, circuit, now, session);
  if (!gate.allow) {
    session.changedAt = now;
    saveSession(tx, session);
    tx.record('session_waiting', now, {
      zone: zone.id, session: id, actor, program: input.program, circuit: circuit.id,
      reason: gate.reason, head: gate.head, jumpCount: gate.jumpCount, waitMs: gate.waitMs,
      requiredStartPowerW: profile.startPowerW,
    });
    return sessionView(tx, session, now, zone);
  }

  const granted = commitStartGrant(tx, layout, circuit, zone, state, session, signals, now, actor);
  if (granted.granted) {
    accountJump(tx, layout, circuit, now, session);
    return sessionView(tx, session, now, zone);
  }

  session.changedAt = now;
  saveSession(tx, session);
  tx.record('session_waiting', now, {
    zone: zone.id, session: id, actor, program: input.program, circuit: circuit.id,
    reason: granted.reason, usedW: granted.usedW, availableW: granted.availableW,
    requiredW: granted.requiredW, requiredStartPowerW: profile.startPowerW,
  });
  return sessionView(tx, session, now, zone);
}

function finish(tx, state, session, command, now, outcome, reason) {
  expireCommand(tx, command, now, reason);
  session.endedAt = now;
  session.outcome = outcome;
  state.current = null;
  state.lastSession = session.id;
  const certifiedRunMs = outcome === 'stopped' ? Math.max(0, Math.min(
    now, session.runDueAt, session.stop.requestedAt,
  ) - session.startedAt) : 0;
  transition(tx, session, 'ended', now, {
    outcome, reason, startedAt: session.startedAt, guests: session.guests, certifiedRunMs,
  });
}

function requireStop(tx, zone, state, session, signals, now, reason, actor = null) {
  if (session.phase === 'waiting') {
    // No executable start action was ever issued, so cancelling the queued
    // group is a pre-delivery cancellation and releases no power commitment.
    session.stop = { reason, actor, requestedAt: now, priorExpiry: null };
    finish(tx, state, session, null, now, 'cancelled_before_delivery', reason);
    return;
  }
  const previous = loadCommand(tx, session);
  session.stop = { reason, actor, requestedAt: now, priorExpiry: previous.expiresAt };
  if (session.phase === 'starting' && previous.firstDeliveredAt === null) {
    finish(tx, state, session, previous, now, 'cancelled_before_delivery', reason);
    return;
  }
  expireCommand(tx, previous, now, reason);
  if (signals.controller.generation !== session.controllerGeneration) {
    hold(tx, zone, state, now, 'controller_binding_changed', previous);
    finish(tx, state, session, previous, now, 'unconfirmed', 'controller_binding_changed');
    return;
  }
  const command = createCommand(tx, zone, session, 'stop', signals.controller, state, now);
  session.commandId = command.id;
  transition(tx, session, 'stopping', now, { reason, actor });
}

export function requestStop(tx, zone, state, session, now, note, actor) {
  if (state.current !== session.id || session.phase === 'ended') {
    conflict('session_inactive', 'This session no longer has control of the zone');
  }
  if (session.phase === 'stopping') {
    conflict('already_stopping', 'The zone is already waiting for a stop');
  }
  requireStop(tx, zone, state, session, zoneSignals(tx, zone, now), now, note.reason, actor);
  return sessionView(tx, session, now, zone);
}

function settleStop(tx, zone, state, session, command, signals, now) {
  if (confirmsPhysicalState(command, signals.controller) && now < command.expiresAt) {
    const outcome = session.startedAt === null ? 'start_interrupted' : 'stopped';
    finish(tx, state, session, command, now, outcome, 'idle_confirmed');
    return;
  }
  let reason = null;
  if (signals.controller.generation !== command.generation) {
    reason = 'controller_binding_changed';
  } else if (command.status === 'rejected') {
    reason = 'stop_rejected';
  } else if (now >= command.expiresAt) {
    reason = 'stop_confirmation_timeout';
  }
  if (reason) {
    hold(tx, zone, state, now, reason, { ...command, expiresAt: Math.max(command.expiresAt, session.stop.priorExpiry) });
    finish(tx, state, session, command, now, 'unconfirmed', reason);
  }
}

function checkIdle(tx, zone, state, signals, now) {
  if (signals.controller.status === 'fresh' && signals.controller.sample.mode === 'running') {
    hold(tx, zone, state, now, 'uncommanded_run');
  }
}

function stopReason(session, command, signals, state, zone, now) {
  if (state.maintenance) {
    return 'maintenance_enabled';
  }
  const reasons = operationReasons(session, signals, zone);
  if (reasons.length) {
    return reasons[0];
  }
  if (session.phase === 'starting') {
    if (command.status === 'rejected') {
      return 'start_rejected';
    }
    if (now >= command.expiresAt) {
      return 'start_confirmation_timeout';
    }
  } else if (session.phase === 'running' &&
      session.runDueAt !== null && now >= session.runDueAt) {
    return 'scheduled_end';
  }
  // A waiting (queued) session has no run deadline; the circuit scheduler and
  // its latest-start deadline own its lifecycle.
  return null;
}

export function reconcile(tx, zone, state, now) {
  const signals = zoneSignals(tx, zone, now);
  if (!state.current) {
    checkIdle(tx, zone, state, signals, now);
    return;
  }
  const session = getSession(tx, state.current);
  if (session.phase === 'waiting') {
    // A queued group has no active control command. Transient door/count/
    // freshness conditions only defer the grant (the scheduler re-evaluates
    // readiness); site maintenance withdraws the queue, and the circuit
    // scheduler closes groups past their latest opening time.
    if (state.maintenance) {
      requireStop(tx, zone, state, session, signals, now, 'maintenance_enabled');
    }
    return;
  }
  const command = loadCommand(tx, session);
  if (session.phase === 'stopping') {
    settleStop(tx, zone, state, session, command, signals, now);
    return;
  }
  const reason = stopReason(session, command, signals, state, zone, now);
  if (reason) {
    requireStop(tx, zone, state, session, signals, now, reason);
    if (!state.current) {
      checkIdle(tx, zone, state, signals, now);
    }
    return;
  }
  if (session.phase === 'starting' && confirmsPhysicalState(command, signals.controller)) {
    session.startedAt = now;
    session.runDueAt = Math.min(now, command.acknowledgement.observedAt) + session.durationMs;
    session.startedBy = command.id;
    expireCommand(tx, command, now, 'running_confirmed');
    transition(tx, session, 'running', now, { dueAt: session.runDueAt });
    if (now >= session.runDueAt) {
      requireStop(tx, zone, state, session, signals, now, 'scheduled_end');
    }
  }
}
