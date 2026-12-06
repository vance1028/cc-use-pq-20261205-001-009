import { timingSafeEqual } from 'node:crypto';
import {
  boolean, digest, identifier, integer, invalid, label, list, oneOf, requiredKeys, token, uniqueIndex,
} from './values.js';

export const ROLES = ['controller', 'occupancy', 'guard'];

export const POWER_PHASES = ['startup', 'steady', 'idle'];

function deviceEntry(device, path) {
  requiredKeys(device, ['id', 'role'], [], path);
  return {
    id: identifier(device.id, `${path}.id`),
    role: oneOf(device.role, `${path}.role`, ROLES),
  };
}

function nonNegativePower(value, path, fallback) {
  if (value === undefined) {
    return fallback;
  }
  return integer(value, path, 0, 100_000_000);
}

function positiveWindow(value, path, fallback) {
  if (value === undefined) {
    return fallback;
  }
  return integer(value, path, 100, 600_000);
}

// A circuit is one shared electrical loop. Every zone on the loop contributes
// its short startup peak plus its sustained draw to the same capacity budget.
function circuitEntry(value, index) {
  const path = `config.circuits[${index}]`;
  requiredKeys(value,
    ['id', 'capacityW'],
    ['name', 'baseLoadW', 'fairnessMs', 'maxJumpCount'],
    path);
  const id = identifier(value.id, `${path}.id`);
  return {
    id,
    name: value.name === undefined ? id : label(value.name, `${path}.name`),
    capacityW: integer(value.capacityW, `${path}.capacityW`, 1, 100_000_000),
    baseLoadW: nonNegativePower(value.baseLoadW, `${path}.baseLoadW`, 0),
    fairnessMs: integer(value.fairnessMs ?? 10_000, `${path}.fairnessMs`, 100, 86_400_000),
    maxJumpCount: integer(value.maxJumpCount ?? 2, `${path}.maxJumpCount`, 0, 100),
  };
}

function circuitMapEntry(key, value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    invalid(`config.circuits.${key}`, 'expected a circuit configuration object');
  }
  return circuitEntry({ id: key, ...value }, key);
}

// Per-program power profile: the peak drawn while the projection segment
// starts and the longest the startup phase may legitimately last.
function programEntry(value, index) {
  const path = `config.programs[${index}]`;
  requiredKeys(value,
    ['id'],
    [
      'name', 'startPowerW', 'startupPowerW', 'peakPowerW', 'startPower',
      'startupMaxMs', 'startupWindowMs', 'maxStartupMs', 'startupTimeoutMs',
      'runPowerW', 'steadyPowerW', 'runningPowerW', 'runPower',
    ],
    path);
  const id = identifier(value.id, `${path}.id`);
  const startPowerW = nonNegativePower(
    value.startPowerW ?? value.startupPowerW ?? value.peakPowerW ?? value.startPower,
    `${path}.startPowerW`, 0);
  const startupMaxMs = positiveWindow(
    value.startupMaxMs ?? value.startupWindowMs ?? value.maxStartupMs ?? value.startupTimeoutMs,
    `${path}.startupMaxMs`, 5_000);
  const runPowerW = nonNegativePower(
    value.runPowerW ?? value.steadyPowerW ?? value.runningPowerW ?? value.runPower,
    `${path}.runPowerW`, 0);
  return {
    id,
    name: value.name === undefined ? id : label(value.name, `${path}.name`),
    startPowerW,
    startupMaxMs,
    runPowerW,
  };
}

function programMapEntry(key, value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    invalid(`config.programs.${key}`, 'expected a program power profile object');
  }
  return programEntry({ id: key, ...value }, key);
}

function entryListOrMap(value, path, arrayEntry, mapEntry) {
  if (value === undefined) {
    return [];
  }
  if (Array.isArray(value)) {
    return value.map((entry, index) => arrayEntry(entry, index));
  }
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).map(([key, entry]) => mapEntry(key, entry));
  }
  invalid(path, 'expected an array or an object keyed by identifier');
}

function zonePowerDefaults(zone, path) {
  const nested = zone.power;
  if (nested !== undefined) {
    if (nested === null || typeof nested !== 'object' || Array.isArray(nested)) {
      invalid(`${path}.power`, 'expected a power profile object');
    }
    requiredKeys(nested, [], ['startPowerW', 'startupMaxMs', 'runPowerW',
      'startupPowerW', 'peakPowerW', 'startupWindowMs', 'steadyPowerW'], `${path}.power`);
  }
  return {
    startPowerW: nonNegativePower(
      zone.startPowerW ?? nested?.startPowerW ?? nested?.startupPowerW ?? nested?.peakPowerW,
      `${path}.startPowerW`, 0),
    startupMaxMs: positiveWindow(
      zone.startupMaxMs ?? nested?.startupMaxMs ?? nested?.startupWindowMs,
      `${path}.startupMaxMs`, 5_000),
    runPowerW: nonNegativePower(
      zone.runPowerW ?? nested?.runPowerW ?? nested?.steadyPowerW,
      `${path}.runPowerW`, 0),
  };
}

function zoneEntry(zone, index) {
  const path = `config.zones[${index}]`;
  requiredKeys(zone, [
    'id', 'name', 'capacity', 'freshMs', 'startTimeoutMs', 'stopTimeoutMs', 'retryMs',
    'maxRunMs', 'requiresEmptyMaintenanceRelease', 'devices',
  ], [
    'circuit', 'circuitId', 'startPowerW', 'startupMaxMs', 'runPowerW', 'power',
  ], path);
  const devices = list(zone.devices, `${path}.devices`, ROLES.length, ROLES.length)
    .map((device, i) => deviceEntry(device, `${path}.devices[${i}]`));
  uniqueIndex(devices, 'role', `${path}.devices`);
  const startTimeoutMs = integer(zone.startTimeoutMs, `${path}.startTimeoutMs`, 20, 300_000);
  const stopTimeoutMs = integer(zone.stopTimeoutMs, `${path}.stopTimeoutMs`, 20, 300_000);
  const circuitId = zone.circuit ?? zone.circuitId ?? null;
  if (circuitId !== null) {
    identifier(circuitId, `${path}.circuit`);
  }
  return {
    id: identifier(zone.id, `${path}.id`),
    name: label(zone.name, `${path}.name`),
    capacity: integer(zone.capacity, `${path}.capacity`, 1, 100),
    freshMs: integer(zone.freshMs, `${path}.freshMs`, 20, 300_000),
    startTimeoutMs,
    stopTimeoutMs,
    retryMs: integer(zone.retryMs, `${path}.retryMs`, 10, Math.min(startTimeoutMs, stopTimeoutMs) - 1),
    maxRunMs: integer(zone.maxRunMs, `${path}.maxRunMs`, 100, 7_200_000),
    requiresEmptyMaintenanceRelease: boolean(zone.requiresEmptyMaintenanceRelease, `${path}.requiresEmptyMaintenanceRelease`),
    circuit: circuitId,
    powerDefaults: zonePowerDefaults(zone, path),
    devices,
  };
}

export function readLayout(value) {
  requiredKeys(value, ['venue', 'zones', 'futureSkewMs', 'historyMs'],
    ['circuits', 'programs'], 'config');
  const entries = list(value.zones, 'config.zones', 1, 32).map(zoneEntry);
  const venue = label(value.venue, 'config.venue');
  const zones = uniqueIndex(entries, 'id', 'config.zones');
  const circuitEntries = entryListOrMap(
    value.circuits, 'config.circuits', circuitEntry, circuitMapEntry,
  );
  const circuits = uniqueIndex(circuitEntries, 'id', 'config.circuits');
  const programEntries = entryListOrMap(
    value.programs, 'config.programs', programEntry, programMapEntry,
  );
  const programs = uniqueIndex(programEntries, 'id', 'config.programs');
  for (const zone of entries) {
    if (zone.circuit !== null && !circuits.has(zone.circuit)) {
      invalid(`config.zones.${zone.id}.circuit`, `unknown circuit ${zone.circuit}`);
    }
  }
  const devices = uniqueIndex(entries.flatMap(zone => zone.devices.map(device => ({
    ...device,
    zone: zone.id,
  }))), 'id', 'config.zones.devices');
  const futureSkewMs = integer(value.futureSkewMs, 'config.futureSkewMs', 0, 60_000);
  const historyMs = integer(value.historyMs, 'config.historyMs', 1_000, 86_400_000);
  return {
    venue, zones, devices, circuits, programs, futureSkewMs, historyMs,
    fingerprint: digest({
      venue, zones: entries, circuits: circuitEntries, programs: programEntries,
      futureSkewMs, historyMs,
    }),
  };
}

export function readCredentials(value, layout) {
  requiredKeys(value, ['operators', 'devices'], [], 'credentials');
  if (!value.devices || typeof value.devices !== 'object' || Array.isArray(value.devices)) {
    invalid('credentials.devices', 'expected an object keyed by device ID');
  }
  requiredKeys(value.devices, [...layout.devices.keys()], [], 'credentials.devices');
  const byFingerprint = new Map();
  const add = (secret, path, principal) => {
    const fingerprint = digest(token(secret, path));
    if (byFingerprint.has(fingerprint)) {
      invalid(path, 'token must be unique across identities');
    }
    byFingerprint.set(fingerprint, principal);
  };
  const staff = list(value.operators, 'credentials.operators', 1, 64).map((operator, index) => {
    const path = `credentials.operators[${index}]`;
    requiredKeys(operator, ['id', 'role', 'token'], [], path);
    const principal = {
      id: identifier(operator.id, `${path}.id`),
      role: oneOf(operator.role, `${path}.role`, ['operator', 'supervisor', 'observer']),
    };
    add(operator.token, `${path}.token`, principal);
    return principal;
  });
  uniqueIndex(staff, 'id', 'credentials.operators');
  if (!staff.some(person => person.role === 'supervisor')) {
    invalid('credentials.operators', 'at least one supervisor is required');
  }
  for (const [id, secret] of Object.entries(value.devices)) {
    add(secret, `credentials.devices.${id}`, { id, role: 'device' });
  }
  const entries = [...byFingerprint].map(([fingerprint, principal]) => [
    Buffer.from(fingerprint, 'hex'), Object.freeze(principal),
  ]);
  return authorization => {
    const match = typeof authorization === 'string' && /^Bearer ([A-Za-z0-9_-]{24,128})$/.exec(authorization);
    if (!match) {
      return null;
    }
    const input = Buffer.from(digest(match[1]), 'hex');
    let result = null;
    for (const [hash, principal] of entries) {
      if (timingSafeEqual(input, hash)) {
        result = principal;
      }
    }
    return result;
  };
}
