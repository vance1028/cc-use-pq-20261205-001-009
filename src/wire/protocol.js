import {
  boolean, identifier, integer, invalid, label, list, oneOf, requiredKeys,
} from './values.js';

export const MAX_BATCH = 64;

export function decodeBatch(value) {
  requiredKeys(value, ['frames'], [], 'batch');
  return list(value.frames, 'batch.frames', 1, MAX_BATCH);
}

const STARTUP_PHASE_ALIASES = new Set([
  'startup', 'peak', 'start', 'starting', 'warming', 'warmup', 'warm_up', 'inrush', 'rise',
]);
const STEADY_PHASE_ALIASES = new Set([
  'steady', 'sustained', 'normal', 'running', 'stable', 'on', 'playback', 'continuous',
]);
const IDLE_PHASE_ALIASES = new Set(['idle', 'off', 'standby', 'stopped', 'shutdown']);

export function normalizePowerPhase(phase) {
  if (typeof phase !== 'string' || !phase.trim()) {
    return null;
  }
  const normalized = phase.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (STARTUP_PHASE_ALIASES.has(normalized)) {
    return 'startup';
  }
  if (STEADY_PHASE_ALIASES.has(normalized)) {
    return 'steady';
  }
  if (IDLE_PHASE_ALIASES.has(normalized)) {
    return 'idle';
  }
  if (normalized.includes('start') || normalized.includes('peak') ||
      normalized.includes('warm') || normalized.includes('rush') || normalized.includes('inrush')) {
    return 'startup';
  }
  if (normalized.includes('steady') || normalized.includes('run') ||
      normalized.includes('normal') || normalized.includes('stable') || normalized.includes('sustain')) {
    return 'steady';
  }
  if (normalized.includes('idle') || normalized.includes('standby') || normalized.includes('off')) {
    return 'idle';
  }
  return normalized;
}

function decodePower(value, path) {
  let phase;
  let watts;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const rawPhase = value.phase ?? value.powerPhase ?? value.stage;
    phase = normalizePowerPhase(rawPhase);
    watts = value.watts ?? value.powerW ?? value.powerWatts ?? value.w;
    if (phase === null && watts === undefined) {
      invalid(`${path}.power`, 'expected a power phase and measured watts');
    }
  } else {
    invalid(`${path}.power`, 'expected a power phase object');
  }
  if (phase === null) {
    phase = watts !== undefined && Number(watts) > 0 ? 'startup' : 'idle';
  }
  if (watts === undefined || watts === null) {
    watts = 0;
  }
  return { phase, watts: integer(watts, `${path}.power.watts`, 0, 100_000_000) };
}

function observation(value, role) {
  switch (role) {
    case 'guard':
      requiredKeys(value, ['closed'], [], 'frame.data');
      return { closed: boolean(value.closed, 'frame.data.closed') };
    case 'occupancy':
      requiredKeys(value, ['count'], [], 'frame.data');
      return { count: integer(value.count, 'frame.data.count', 0, 1_000) };
    case 'controller': {
      requiredKeys(value, ['mode', 'commandId'],
        ['power', 'powerW', 'powerWatts', 'powerPhase'], 'frame.data');
      const mode = oneOf(value.mode, 'frame.data.mode', ['idle', 'running', 'fault']);
      const commandId = value.commandId === null ? null : identifier(value.commandId, 'frame.data.commandId');
      if (mode === 'running' && commandId === null) {
        invalid('frame.data.commandId', 'running mode requires command identity');
      }
      const data = { mode, commandId };
      if (value.power !== undefined) {
        data.power = decodePower(value.power, 'frame.data');
      } else if (value.powerW !== undefined || value.powerWatts !== undefined || value.powerPhase !== undefined) {
        data.power = decodePower({
          phase: value.powerPhase,
          watts: value.powerW ?? value.powerWatts,
        }, 'frame.data');
      }
      return data;
    }
    default:
      invalid('frame.data', 'device role has no observation format');
  }
}

function commandAck(value) {
  requiredKeys(value, ['commandId', 'result'], ['reason'], 'frame.data');
  const result = oneOf(value.result, 'frame.data.result', ['applied', 'rejected']);
  const reason = Object.hasOwn(value, 'reason') ? label(value.reason, 'frame.data.reason') : null;
  if (result === 'rejected' && reason === null) {
    invalid('frame.data.reason', 'rejection requires a reason');
  }
  if (result === 'applied' && reason !== null) {
    invalid('frame.data.reason', 'applied commands cannot carry a rejection reason');
  }
  return {
    commandId: identifier(value.commandId, 'frame.data.commandId'),
    result,
    reason,
  };
}

export function decodeFrame(value, role) {
  requiredKeys(value, ['generation', 'boot', 'seq', 'observedAt', 'kind', 'data'], [], 'frame');
  const kinds = role === 'controller' ? ['sample', 'ack'] : ['sample'];
  const kind = oneOf(value.kind, 'frame.kind', kinds);
  return {
    generation: integer(value.generation, 'frame.generation', 1),
    boot: identifier(value.boot, 'frame.boot'),
    seq: integer(value.seq, 'frame.seq', 1),
    observedAt: integer(value.observedAt, 'frame.observedAt'),
    kind,
    data: kind === 'sample' ? observation(value.data, role) : commandAck(value.data),
  };
}

export function decodePoll(value) {
  requiredKeys(value, ['generation', 'boot'], [], 'poll');
  return {
    generation: integer(value.generation, 'poll.generation', 1),
    boot: identifier(value.boot, 'poll.boot'),
  };
}

export function decodePair(value) {
  requiredKeys(value, ['expectedGeneration', 'boot'], [], 'pair');
  return {
    expectedGeneration: integer(value.expectedGeneration, 'pair.expectedGeneration'),
    boot: identifier(value.boot, 'pair.boot'),
  };
}

export const START_DEADLINE_FIELDS = ['latestStartAt', 'deadlineAt', 'startDeadlineAt'];
export const START_WAIT_FIELDS = ['maxWaitMs', 'waitMs'];

export function decodeStart(value) {
  requiredKeys(value, ['program', 'guests', 'durationMs'],
    [...START_DEADLINE_FIELDS, ...START_WAIT_FIELDS], 'start');
  const input = {
    program: identifier(value.program, 'start.program'),
    guests: integer(value.guests, 'start.guests', 1, 100),
    durationMs: integer(value.durationMs, 'start.durationMs', 1, 7_200_000),
  };
  for (const field of START_DEADLINE_FIELDS) {
    if (value[field] !== undefined) {
      input.latestStartAt = integer(value[field], `start.${field}`, 0, Number.MAX_SAFE_INTEGER);
      break;
    }
  }
  for (const field of START_WAIT_FIELDS) {
    if (value[field] !== undefined) {
      input.maxWaitMs = integer(value[field], `start.${field}`, 1, 7_200_000);
      break;
    }
  }
  return input;
}

// Resolve the operator-supplied latest opening time against the gateway's
// monotonic logical clock. Absolute fields are epoch milliseconds; relative
// wait budgets are measured from the request timestamp.
export function resolveDeadline(input, now) {
  if (input.latestStartAt !== undefined) {
    return input.latestStartAt;
  }
  if (input.maxWaitMs !== undefined) {
    return now + input.maxWaitMs;
  }
  return null;
}

export function decodeNote(value, path) {
  requiredKeys(value, ['reason'], [], path);
  return { reason: label(value.reason, `${path}.reason`) };
}

export function decodeMaintenance(value) {
  requiredKeys(value, ['enabled', 'reason'], [], 'maintenance');
  return {
    enabled: boolean(value.enabled, 'maintenance.enabled'),
    reason: label(value.reason, 'maintenance.reason'),
  };
}
