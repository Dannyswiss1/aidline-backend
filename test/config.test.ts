import { readFileSync } from 'node:fs';

import { Networks } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';

import { configSchema, loadConfig } from '../src/config.js';

describe('loadConfig', () => {
  it('uses development defaults when nothing is set', () => {
    const config = loadConfig({});
    expect(config).toMatchObject({
      PORT: 4000,
      HOST: '0.0.0.0',
      PUBLIC_BASE_URL: 'http://localhost:4000',
      DATABASE_STATEMENT_TIMEOUT_MS: 5000,
      AIDLINE_NETWORK: 'testnet',
      AIDLINE_RPC_URL: 'https://soroban-testnet.stellar.org',
      AIDLINE_CONTRACT_ID: '',
      INDEXER_POLL_MS: 5000,
      INDEXER_ENABLED: true,
      METRICS_ENABLED: true,
      UPLOAD_DIR: 'uploads',
      STORAGE_DRIVER: 'local',
      GDACS_ENABLED: true,
      GDACS_POLL_MS: 300000,
      WEBHOOK_POLL_MS: 5000,
      WEBHOOK_MAX_ATTEMPTS: 5,
      WEBHOOK_DELIVERY_RETENTION_DAYS: 90,
      WEBHOOK_ALLOW_PRIVATE_URLS: false,
      DATABASE_POOL_MAX: 10,
    });
    expect(config.INDEXER_START_LEDGER).toBeUndefined();
  });

  it('treats empty strings like unset variables so the defaults apply', () => {
    const config = loadConfig({ PORT: '', AIDLINE_NETWORK: '', INDEXER_POLL_MS: '' });
    expect(config.PORT).toBe(4000);
    expect(config.AIDLINE_NETWORK).toBe('testnet');
    expect(config.INDEXER_POLL_MS).toBe(5000);
  });

  it('accepts an optional metrics bearer token', () => {
    expect(loadConfig({ METRICS_TOKEN: 'metrics-secret' }).METRICS_TOKEN).toBe('metrics-secret');
    expect(loadConfig({}).METRICS_TOKEN).toBeUndefined();
  });

  it('removes a trailing slash from PUBLIC_BASE_URL', () => {
    expect(loadConfig({ PUBLIC_BASE_URL: 'https://api.example.org/' }).PUBLIC_BASE_URL).toBe(
      'https://api.example.org',
    );
  });

  it('splits CORS_ORIGINS on commas and trims spaces', () => {
    const config = loadConfig({ CORS_ORIGINS: 'https://a.example, https://b.example ,http://c' });
    expect(config.corsOrigins).toEqual(['https://a.example', 'https://b.example', 'http://c']);
  });

  it('treats a lone wildcard in CORS_ORIGINS as allowing every origin', () => {
    expect(loadConfig({ CORS_ORIGINS: ' * ' }).corsOrigins).toBe(true);
  });

  it('rejects CORS_ORIGINS entries that are not http(s) origins', () => {
    expect(() => loadConfig({ CORS_ORIGINS: 'not an origin' })).toThrow(/CORS_ORIGINS/);
    expect(() => loadConfig({ CORS_ORIGINS: 'ftp://a.example' })).toThrow(/CORS_ORIGINS/);
    expect(() => loadConfig({ CORS_ORIGINS: 'https://a.example/path' })).toThrow(/CORS_ORIGINS/);
    expect(() => loadConfig({ CORS_ORIGINS: '*, https://a.example' })).toThrow(/CORS_ORIGINS/);
  });

  it('picks the network passphrase that matches AIDLINE_NETWORK', () => {
    expect(loadConfig({ AIDLINE_NETWORK: 'testnet' }).networkPassphrase).toBe(Networks.TESTNET);
    expect(loadConfig({ AIDLINE_NETWORK: 'mainnet' }).networkPassphrase).toBe(Networks.PUBLIC);
    expect(loadConfig({ AIDLINE_NETWORK: 'futurenet' }).networkPassphrase).toBe(Networks.FUTURENET);
  });

  it('parses numbers and booleans from strings', () => {
    const config = loadConfig({
      PORT: '8080',
      INDEXER_POLL_MS: '2500',
      INDEXER_START_LEDGER: '123456',
      INDEXER_ENABLED: 'false',
      METRICS_ENABLED: 'false',
    });
    expect(config.PORT).toBe(8080);
    expect(config.INDEXER_POLL_MS).toBe(2500);
    expect(config.INDEXER_START_LEDGER).toBe(123456);
    expect(config.INDEXER_ENABLED).toBe(false);
    expect(config.METRICS_ENABLED).toBe(false);
  });

  it('rejects an unknown network', () => {
    expect(() => loadConfig({ AIDLINE_NETWORK: 'devnet' })).toThrow();
  });

  it('rejects a poll interval below one second', () => {
    expect(() => loadConfig({ INDEXER_POLL_MS: '999' })).toThrow();
  });

  it('validates webhook delivery retention days', () => {
    expect(
      loadConfig({ WEBHOOK_DELIVERY_RETENTION_DAYS: '30' }).WEBHOOK_DELIVERY_RETENTION_DAYS,
    ).toBe(30);
    expect(() => loadConfig({ WEBHOOK_DELIVERY_RETENTION_DAYS: '0' })).toThrow();
  });

  it('rejects a PUBLIC_BASE_URL that is not a URL', () => {
    expect(() => loadConfig({ PUBLIC_BASE_URL: 'not a url' })).toThrow();
  });

  it('rejects a boolean flag that is not true or false', () => {
    expect(() => loadConfig({ INDEXER_ENABLED: 'yes' })).toThrow();
  });

  it('requires the contract and token ids in production', () => {
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(
      /AIDLINE_CONTRACT_ID and AIDLINE_TOKEN_ID/,
    );
    expect(() => loadConfig({ NODE_ENV: 'production', AIDLINE_CONTRACT_ID: 'C...' })).toThrow(
      /AIDLINE_TOKEN_ID/,
    );
    expect(() => loadConfig({ NODE_ENV: 'production', AIDLINE_TOKEN_ID: 'C...' })).toThrow(
      /AIDLINE_CONTRACT_ID/,
    );
  });

  it('keeps the current behaviour outside production', () => {
    expect(loadConfig({}).AIDLINE_CONTRACT_ID).toBe('');
    expect(loadConfig({ NODE_ENV: 'test' }).AIDLINE_TOKEN_ID).toBe('');
    expect(
      loadConfig({
        NODE_ENV: 'production',
        AIDLINE_CONTRACT_ID: 'C...',
        AIDLINE_TOKEN_ID: 'C...',
      }).AIDLINE_CONTRACT_ID,
    ).toBe('C...');
  });
});

describe('docs/ENVIRONMENT.md', () => {
  const doc = readFileSync(new URL('../docs/ENVIRONMENT.md', import.meta.url), 'utf8');
  // Variables are the first cell of a table row, for example "| `PORT` | ...".
  const documented = new Set(
    [...doc.matchAll(/^\| `([A-Z][A-Z0-9_]*)`\s*\|/gm)].map((m) => m[1]!),
  );
  const configured = new Set(Object.keys(configSchema.shape));

  it('lists every setting in src/config.ts', () => {
    expect([...configured].filter((key) => !documented.has(key))).toEqual([]);
  });

  it('documents no setting that src/config.ts does not define', () => {
    expect([...documented].filter((key) => !configured.has(key))).toEqual([]);
  });
});
