import { commandView, createCommand, loadCommand } from '../control/outbox.js';
import { zoneSignals } from './devices.js';
import { signalReasons } from './interlocks.js';
import { normalizePowerPhase } from '../wire/protocol.js';

export const DEFAULT_STARTUP_MAX_MS = 5_000;

function zoneState(tx, zoneId) {
  return tx.get('zone', zoneId) ?? {
    current: null,
    lastSession: null,
    commandCounter: 0,
    maintenance: null,
    incident: null,
  };
}

export function circuitZones(layout, circuitId) {
  return [...layout.zones.values()].filter(zone => zone.circuit === circuitId);
}

// Resolve the power profile declared for a program, falling back to the
// zone-level defaults and finally to conservative neutral defaults. Open
// sessions carry a snapshot so later layout edits cannot rewrite history.
export function resolvePower(layout, zone, programId, snapshot = null) {
  if (snapshot && typeof snapshot === 'object') {
    return {
      circuit: snapshot.circuit ?? zone?.circuit ?? null,
      program: snapshot.program ?? programId,
      startPowerW: Number.isInteger(snapshot.startPowerW) ? snapshot.startPowerW : 0,
      startupMaxMs: Number.isInteger(snapshot.startupMaxMs) ? snapshot.startupMaxMs : DEFAULT_STARTUP_MAX_MS,
      runPowerW: Number.isInteger(snapshot.runPowerW) ? snapshot.runPowerW : 0,
    };
  }
  const program = layout.programs?.get(programId);
  const defaults = zone?.powerDefaults ?? {};
  return {
    circuit: zone?.circuit ?? null,
    program: programId,
    startPowerW: program?.startPowerW ?? defaults.startPowerW ?? 0,
    startupMaxMs: program?.startupMaxMs ?? defaults.startupMaxMs ?? DEFAULT_STARTUP_MAX_MS,
    runPowerW: program?.runPowerW ?? defaults.runPowerW ?? 0,
  };
}

function powerEvidence(tx, zone, now) {
  const signals = zoneSignals(tx, zone, now);
  const signal = signals.controller;
  if (signal.status !== 'fresh' || !signal.sample?.power) {
    return null;
  }
  const measured = signal.sample.power;
  return {
    phase: normalizePowerPhase(measured.phase) ?? measured.phase,
    watts: measured.watts,
    at: signal.sample.at ?? null,
  };
}

// Conditions that must still hold for an already-queued group to be granted a
// window. Unlike admissionReasons this does not treat the zone's own current
// (waiting) session as an active blocker.
export function waitingReasons(state, signals, zone, session) {
  const reasons = signalReasons(signals, zone);
  if (state.maintenance) {
    reasons.push('maintenance');
  }
  if (state.incident) {
    reasons.push('safety_hold');
  }
  if (signals.controller.status === 'fresh' && signals.controller.sample.mode !== 'idle') {
    reasons.push('controller_not_idle');
  }
  if (signals.occupancy.status === 'fresh' &&
      signals.occupancy.sample.count !== session.guests) {
    reasons.push('guest_count_mismatch');
  }
  return reasons;
}

function loadStartCommand(tx, session) {
  const id = session.startCommandId
    ?? session.startedBy
    ?? (session.phase === 'starting' ? session.commandId : null);
  return id ? tx.get('command', id) : null;
}

// The power a session currently commits to the shared loop. Startup peaks are
// counted from the moment the window is granted (before any telemetry) and
// remain committed until measured evidence or the configured startup ceiling
// proves the startup phase is over. Delivered-but-unconfirmed start commands
// always count: the controller may execute them even if reports are lost.
export function sessionClaim(tx, layout, zone, session, now) {
  const profile = resolvePower(layout, zone, session.program, session.power);
  if (session.phase === 'waiting' || session.phase === 'ended') {
    return null;
  }
  const startCommand = loadStartCommand(tx, session);
  const evidence = powerEvidence(tx, zone, now);

  if (session.phase === 'running') {
    const beginAt = startCommand?.firstDeliveredAt
      ?? startCommand?.createdAt ?? session.startedAt ?? session.changedAt ?? now;
    const startupEndedEvidence = evidence?.phase === 'steady';
    const startupCeilingReached = now >= beginAt + profile.startupMaxMs;
    if (!startupEndedEvidence && !startupCeilingReached) {
      return {
        kind: 'startup', watts: profile.startPowerW, startupActive: true,
        committed: true, evidence,
      };
    }
    const steadyWatts = evidence?.phase === 'steady' ? evidence.watts : profile.runPowerW;
    return {
      kind: 'steady', watts: steadyWatts, startupActive: false,
      releasedBy: startupEndedEvidence ? 'power_phase_steady' : 'startup_window_ceiling',
      evidence,
    };
  }

  if (session.phase === 'starting') {
    const executable = startCommand
      && startCommand.resolvedAt === null
      && ['queued', 'delivered', 'applied'].includes(startCommand.status)
      && now < startCommand.expiresAt;
    if (executable) {
      return {
        kind: 'startup', watts: profile.startPowerW, startupActive: true,
        committed: true, commandStatus: startCommand.status,
        delivered: startCommand.firstDeliveredAt !== null, evidence,
      };
    }
    return null;
  }

  if (session.phase === 'stopping' && session.startedAt !== null) {
    const watts = evidence?.phase === 'idle' ? 0
      : evidence?.phase === 'steady' ? evidence.watts
        : profile.runPowerW;
    return { kind: 'steady', watts, stopping: true, evidence };
  }
  return null;
}

function compareFifo(a, b) {
  return a.requestedAt - b.requestedAt || a.sessionId.localeCompare(b.sessionId);
}

function compareJumper(a, b) {
  return (a.deadlineAt ?? Number.MAX_SAFE_INTEGER) - (b.deadlineAt ?? Number.MAX_SAFE_INTEGER)
    || a.startPowerW - b.startPowerW
    || a.requestedAt - b.requestedAt
    || a.sessionId.localeCompare(b.sessionId);
}

export function isProtectedCandidate(candidate, circuit) {
  return candidate.waitMs >= circuit.fairnessMs
    || candidate.jumpCount >= circuit.maxJumpCount;
}

// Pure read model of one circuit at time `now`: committed load, available
// capacity and the ordered queue of groups still waiting for a window.
export function circuitSnapshot(tx, layout, circuit, now) {
  const zones = circuitZones(layout, circuit.id);
  const claims = [];
  const waiting = [];
  for (const zone of zones) {
    const state = zoneState(tx, zone.id);
    const session = state.current ? tx.get('session', state.current) : null;
    if (!session) {
      continue;
    }
    if (session.phase === 'waiting') {
      const signals = zoneSignals(tx, zone, now);
      const reasons = waitingReasons(state, signals, zone, session);
      const profile = resolvePower(layout, zone, session.program, session.power);
      const waitMs = Math.max(0, now - session.requestedAt);
      const candidate = {
        sessionId: session.id,
        zoneId: zone.id,
        zoneName: zone.name,
        program: session.program,
        guests: session.guests,
        requestedAt: session.requestedAt,
        waitMs,
        deadlineAt: session.deadlineAt ?? null,
        deadlineMs: session.deadlineAt != null ? Math.max(0, session.deadlineAt - now) : null,
        startPowerW: profile.startPowerW,
        startupMaxMs: profile.startupMaxMs,
        runPowerW: profile.runPowerW,
        jumpCount: session.jumpCount ?? 0,
        ready: reasons.length === 0,
        reasons,
        protected: false,
        exceedsCapacity: profile.startPowerW > circuit.capacityW - circuit.baseLoadW,
        startup: { state: 'waiting', code: 'waiting', label: '尚在等候' },
      };
      candidate.protected = candidate.ready &&
        !candidate.exceedsCapacity && isProtectedCandidate(candidate, circuit);
      waiting.push(candidate);
    } else {
      const claim = sessionClaim(tx, layout, zone, session, now);
      if (claim) {
        claims.push({ zoneId: zone.id, zoneName: zone.name, sessionId: session.id, phase: session.phase, ...claim });
      }
    }
  }
  const baseLoadW = circuit.baseLoadW ?? 0;
  const startupW = claims.filter(claim => claim.kind === 'startup')
    .reduce((sum, claim) => sum + claim.watts, 0);
  const steadyW = claims.filter(claim => claim.kind !== 'startup')
    .reduce((sum, claim) => sum + claim.watts, 0);
  const usedW = baseLoadW + startupW + steadyW;
  const fifoWaiting = [...waiting].sort(compareFifo);
  fifoWaiting.forEach((candidate, index) => {
    candidate.queuePosition = index + 1;
    candidate.isHead = index === 0;
    // A snapshot-time hint for the duty board; the scheduler re-checks inside
    // the granting transaction so this never drives a commit by itself.
    candidate.fitsNow = candidate.ready && usedW + candidate.startPowerW <= circuit.capacityW;
  });
  return {
    circuit, zones, claims, waiting: fifoWaiting,
    baseLoadW, startupW, steadyW, usedW,
    capacityW: circuit.capacityW,
    availableW: circuit.capacityW - usedW,
  };
}

// The four-way recovery classification requested by the duty view. The session
// lifecycle phase remains available separately; this is the power/opening
// certainty state.
export function describeStartup(tx, zone, session, now) {
  const power = session.power ?? null;
  const info = {
    state: null,
    code: null,
    label: null,
    circuit: power?.circuit ?? zone?.circuit ?? null,
    program: session.program,
    startPowerW: power?.startPowerW ?? null,
    startupMaxMs: power?.startupMaxMs ?? null,
    runPowerW: power?.runPowerW ?? null,
    deadlineAt: session.deadlineAt ?? null,
    waitMs: Number.isInteger(session.requestedAt) ? Math.max(0, now - session.requestedAt) : null,
    jumpCount: session.jumpCount ?? 0,
    dispatched: false,
    acknowledged: false,
    startupPhase: null,
    evidence: null,
  };
  if (session.phase === 'waiting') {
    return { ...info, state: 'waiting', code: 'waiting', label: '尚在等候' };
  }
  if (session.phase === 'ended') {
    return { ...info, state: 'ended', code: 'ended', label: '场次已结束', outcome: session.outcome ?? null };
  }
  const startCommand = loadStartCommand(tx, session);
  const dispatched = Boolean(startCommand?.firstDeliveredAt);
  const acknowledged = startCommand?.status === 'applied'
    || startCommand?.acknowledgement?.result === 'applied';
  info.dispatched = dispatched;
  info.acknowledged = acknowledged;

  if (session.phase === 'running') {
    const evidence = zone ? powerEvidence(tx, zone, now) : null;
    const beginAt = startCommand?.firstDeliveredAt
      ?? startCommand?.createdAt ?? session.startedAt ?? session.changedAt ?? now;
    const startupEnded = evidence?.phase === 'steady'
      || now >= beginAt + (power?.startupMaxMs ?? DEFAULT_STARTUP_MAX_MS);
    info.startupPhase = startupEnded ? 'steady' : 'startup';
    info.evidence = evidence ? { phase: evidence.phase, watts: evidence.watts, at: evidence.at } : null;
    return { ...info, state: 'running', code: 'confirmed_running', label: '确已开场' };
  }

  if (session.phase === 'starting') {
    if (!dispatched) {
      return { ...info, state: 'window', code: 'window_granted', label: '已有启动窗口' };
    }
    if (acknowledged) {
      return { ...info, state: 'window', code: 'startup_acknowledged', label: '已有启动窗口' };
    }
    return { ...info, state: 'unknown', code: 'startup_result_unknown', label: '启动结果未明' };
  }

  if (session.startedAt !== null) {
    return { ...info, state: 'running', code: 'confirmed_running', label: '确已开场（停场中）' };
  }
  if (!dispatched) {
    return { ...info, state: 'window', code: 'window_granted', label: '已有启动窗口' };
  }
  return { ...info, state: 'unknown', code: 'startup_result_unknown', label: '启动结果未明' };
}

export function circuitPowerSummary(tx, layout, circuit, now) {
  const snap = circuitSnapshot(tx, layout, circuit, now);
  return {
    id: circuit.id,
    name: circuit.name,
    capacityW: circuit.capacityW,
    baseLoadW: circuit.baseLoadW,
    startupW: snap.startupW,
    steadyW: snap.steadyW,
    usedW: snap.usedW,
    availableW: snap.availableW,
    waitingCount: snap.waiting.length,
  };
}

export function circuitBoard(tx, layout, circuit, now) {
  const snap = circuitSnapshot(tx, layout, circuit, now);
  const claimBySession = new Map(snap.claims.map(claim => [claim.sessionId, claim]));
  const zones = snap.zones.map(zone => {
    const state = zoneState(tx, zone.id);
    const session = state.current ? tx.get('session', state.current) : null;
    if (!session) {
      return { id: zone.id, name: zone.name, circuit: circuit.id, currentSession: null };
    }
    return {
      id: zone.id,
      name: zone.name,
      circuit: circuit.id,
      currentSession: {
        ...session,
        command: commandView(loadCommand(tx, session)),
        startup: describeStartup(tx, zone, session, now),
        powerClaimW: claimBySession.get(session.id)?.watts ?? 0,
      },
    };
  });
  return {
    id: circuit.id,
    name: circuit.name,
    capacityW: circuit.capacityW,
    baseLoadW: circuit.baseLoadW,
    fairness: { fairnessMs: circuit.fairnessMs, maxJumpCount: circuit.maxJumpCount },
    power: {
      capacityW: circuit.capacityW,
      baseLoadW: circuit.baseLoadW,
      startupW: snap.startupW,
      steadyW: snap.steadyW,
      usedW: snap.usedW,
      availableW: snap.availableW,
      overCapacity: snap.usedW > circuit.capacityW,
    },
    waiting: snap.waiting,
    active: snap.claims.map(claim => ({ ...claim })),
    zones,
    now,
  };
}

function emitSessionPhase(tx, session, phase, now, details) {
  session.phase = phase;
  session.changedAt = now;
  tx.put('session', session.id, session);
  tx.record(`session_${phase}`, now, {
    zone: session.zone, session: session.id, commandId: session.commandId, ...details,
  });
}

// Grant the startup window for one queued session: the capacity check counts
// every existing commitment first, then the durable start command is created
// through the same outbox as the legacy path.
export function commitStartGrant(tx, layout, circuit, zone, state, session, signals, now, actor) {
  const profile = resolvePower(layout, zone, session.program, session.power);
  const snap = circuitSnapshot(tx, layout, circuit, now);
  if (snap.usedW + profile.startPowerW > circuit.capacityW) {
    return {
      granted: false,
      reason: 'power_capacity',
      usedW: snap.usedW,
      availableW: snap.availableW,
      requiredW: profile.startPowerW,
    };
  }
  const command = createCommand(tx, zone, session, 'start', signals.controller, state, now);
  command.startPowerW = profile.startPowerW;
  command.startupMaxMs = profile.startupMaxMs;
  command.runPowerW = profile.runPowerW;
  tx.put('command', command.id, command);
  session.power = {
    circuit: circuit.id,
    program: session.program,
    startPowerW: profile.startPowerW,
    startupMaxMs: profile.startupMaxMs,
    runPowerW: profile.runPowerW,
  };
  session.startCommandId = command.id;
  session.commandId = command.id;
  emitSessionPhase(tx, session, 'starting', now, {
    actor: actor ?? null,
    power: {
      circuit: circuit.id,
      startPowerW: profile.startPowerW,
      startupMaxMs: profile.startupMaxMs,
      runPowerW: profile.runPowerW,
    },
  });
  return { granted: true, command };
}

export function expireOverdueWaiting(tx, layout, circuit, now) {
  const expired = [];
  for (const zone of circuitZones(layout, circuit.id)) {
    const state = zoneState(tx, zone.id);
    if (!state.current) {
      continue;
    }
    const session = tx.get('session', state.current);
    if (!session || session.phase !== 'waiting' || session.deadlineAt == null || now <= session.deadlineAt) {
      continue;
    }
    session.endedAt = now;
    session.outcome = 'cancelled_before_delivery';
    state.current = null;
    state.lastSession = session.id;
    session.phase = 'ended';
    session.changedAt = now;
    tx.put('session', session.id, session);
    tx.put('zone', zone.id, state);
    tx.record('session_ended', now, {
      zone: zone.id,
      session: session.id,
      outcome: 'cancelled_before_delivery',
      reason: 'latest_start_deadline',
      startedAt: null,
      guests: session.guests,
      certifiedRunMs: 0,
    });
    expired.push(session.id);
  }
  return expired;
}

// When a newly accepted group is granted while an older group is still
// waiting, record the bypass against the oldest eligible head so the
// fairness limit can prevent endless queue jumping.
export function accountJump(tx, layout, circuit, now, grantedSession) {
  const snap = circuitSnapshot(tx, layout, circuit, now);
  const older = snap.waiting
    .filter(candidate => candidate.sessionId !== grantedSession.id &&
      (candidate.requestedAt < grantedSession.requestedAt ||
        (candidate.requestedAt === grantedSession.requestedAt &&
          candidate.sessionId < grantedSession.id)))
    .sort(compareFifo);
  const head = older[0];
  if (!head || !head.ready || head.exceedsCapacity) {
    return null;
  }
  const session = tx.get('session', head.sessionId);
  if (!session || session.phase !== 'waiting') {
    return null;
  }
  session.jumpCount = (session.jumpCount ?? 0) + 1;
  tx.put('session', session.id, session);
  tx.record('session_queue_jumped', now, {
    zone: head.zoneId,
    session: session.id,
    circuit: circuit.id,
    jumpedBy: grantedSession.id,
    jumpCount: session.jumpCount,
  });
  return { head: session.id, jumpCount: session.jumpCount };
}

// Admission gate used while creating a new request: a starvation-protected
// oldest group keeps its window even if a newer small job would fit.
export function fairnessGate(tx, layout, circuit, now, newSession) {
  const snap = circuitSnapshot(tx, layout, circuit, now);
  const fifo = [...snap.waiting].sort(compareFifo);
  const head = fifo[0];
  if (!head || head.sessionId === newSession.id || !head.ready || head.exceedsCapacity) {
    return { allow: true };
  }
  if (isProtectedCandidate(head, circuit)) {
    return {
      allow: false,
      reason: 'queue_fairness_protection',
      head: head.sessionId,
      jumpCount: head.jumpCount,
      waitMs: head.waitMs,
    };
  }
  return { allow: true, head: head.sessionId };
}

// Scheduler pass. Called after every floor write and on the periodic tick.
// Grants the oldest group whenever it fits; otherwise permits deadline-aware
// small jobs to jump, unless the longest-waiting head has exhausted its
// fairness tolerance.
export function pumpCircuit(tx, layout, circuitId, now) {
  const circuit = layout.circuits?.get(circuitId);
  if (!circuit) {
    return { circuit: circuitId, granted: [], expired: [], blocked: null };
  }
  const expired = expireOverdueWaiting(tx, layout, circuit, now);
  const granted = [];
  const snap = circuitSnapshot(tx, layout, circuit, now);
  if (snap.waiting.length === 0) {
    return { circuit: circuitId, granted, expired, blocked: null };
  }
  const fifo = [...snap.waiting].sort(compareFifo);
  const head = fifo[0];
  const headZone = layout.zones.get(head.zoneId);
  const headState = zoneState(tx, head.zoneId);
  const headSession = tx.get('session', head.sessionId);
  const headSignals = zoneSignals(tx, headZone, now);

  const headFits = head.ready && snap.usedW + head.startPowerW <= circuit.capacityW;
  if (headFits && headSession?.phase === 'waiting') {
    const result = commitStartGrant(tx, layout, circuit, headZone, headState, headSession, headSignals, now, null);
    if (result.granted) {
      tx.put('zone', head.zoneId, headState);
      granted.push(head.sessionId);
    }
    return { circuit: circuitId, granted, expired, blocked: null };
  }

  const headProtected = head.ready && !head.exceedsCapacity && isProtectedCandidate(head, circuit);
  if (headProtected) {
    return { circuit: circuitId, granted, expired, blocked: head.sessionId, reason: 'queue_fairness_protection' };
  }

  const jumpers = fifo.slice(1).filter(candidate => candidate.ready).sort(compareJumper);
  for (const candidate of jumpers) {
    const live = tx.get('session', candidate.sessionId);
    if (!live || live.phase !== 'waiting') {
      continue;
    }
    const zone = layout.zones.get(candidate.zoneId);
    const state = zoneState(tx, candidate.zoneId);
    const signals = zoneSignals(tx, zone, now);
    const result = commitStartGrant(tx, layout, circuit, zone, state, live, signals, now, null);
    if (!result.granted) {
      continue;
    }
    tx.put('zone', zone.id, state);
    granted.push(candidate.sessionId);
    const headLive = tx.get('session', head.sessionId);
    if (headLive?.phase === 'waiting' && head.ready) {
      headLive.jumpCount = (headLive.jumpCount ?? 0) + 1;
      tx.put('session', headLive.id, headLive);
      tx.record('session_queue_jumped', now, {
        zone: head.zoneId,
        session: headLive.id,
        circuit: circuit.id,
        jumpedBy: live.id,
        jumpCount: headLive.jumpCount,
      });
    }
  }
  return { circuit: circuitId, granted, expired, blocked: null };
}

// One scheduler pass over every configured circuit. The periodic tick drives
// the same per-zone pump through editZone; this helper is available for an
// explicit whole-venue pass and for diagnostics.
export function scheduleAllCircuits(tx, layout, now) {
  return [...layout.circuits.values()].map(circuit => pumpCircuit(tx, layout, circuit.id, now));
}
