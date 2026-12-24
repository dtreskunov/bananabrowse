import { readFileSync, lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { serviceOrigin } from '../shared/protocol.js';
import { Fault, requireValue } from './errors.js';

type Env = Record<string, string | undefined>;
/** An OAuth identity; `url` is the origin hosting its client metadata document. */
export interface Agent {
  id: string;
  name: string;
  url: string;
}
export interface Config {
  origin: string;
  bind: string;
  port: number;
  db: string;
  artifacts?: string | null;
  protectedOrigins: string[];
  pairingSecret: string | null;
  fetchClientMetadata?: (url: URL) => Promise<unknown>;
  now?: () => number;
}

function secret(env: Env, name: string): string | null {
  requireValue(!(env[name] && env[`${name}_FILE`]), 'SECRET_CONFIG_AMBIGUOUS');
  if (env[`${name}_FILE`]) {
    const stat = lstatSync(env[`${name}_FILE`]!);
    requireValue(stat.isFile() && (stat.mode & 0o077) === 0, 'SECRET_FILE_PERMISSIONS');
    const value = readFileSync(env[`${name}_FILE`]!, 'utf8').trim();
    requireValue(value.length >= 32 && value.length <= 4096, 'WEAK_SECRET');
    return value;
  }
  const value = env[name] || undefined;
  requireValue(value === undefined || (value.length >= 32 && value.length <= 4096), 'WEAK_SECRET');
  return value || null;
}

export function loadConfig(env: Env = process.env): Config {
  requireValue(Boolean(env.BANANABROWSE_ORIGIN), 'SERVICE_ORIGIN_REQUIRED');
  let origin: string;
  try {
    origin = serviceOrigin(env.BANANABROWSE_ORIGIN!);
  } catch {
    throw new Fault('INVALID_SERVICE_ORIGIN');
  }
  const port = Number(env.BANANABROWSE_PORT || 18792);
  requireValue(Number.isInteger(port) && port > 0 && port <= 65535, 'INVALID_PORT');
  const protectedOrigins = [origin];
  try {
    protectedOrigins.push(
      ...(env.BANANABROWSE_PROTECTED_ORIGINS || '')
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean)
        .map((value) => new URL(value).origin),
    );
  } catch {
    throw new Fault('INVALID_PROTECTED_ORIGIN');
  }
  const db = env.BANANABROWSE_DB || './data/bananabrowse.db';
  const artifacts = env.BANANABROWSE_ARTIFACTS_DIR || (db === ':memory:' ? null : join(dirname(db), 'artifacts'));
  return {
    origin,
    bind: env.BANANABROWSE_BIND || '127.0.0.1',
    port,
    db,
    artifacts,
    protectedOrigins: [...new Set(protectedOrigins)],
    pairingSecret: secret(env, 'BANANABROWSE_PAIRING_SECRET'),
  };
}
