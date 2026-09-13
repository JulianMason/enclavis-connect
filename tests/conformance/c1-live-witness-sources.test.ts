import { createServer } from 'node:http';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureC1LiveWitnessSources, stopC1LiveWitnessSources } from '../../scripts/c1-live-witness-sources.mjs';

const roots: string[] = [];
const firstFreePort = async (): Promise<number> => await new Promise((resolve, reject) => {
  const server = createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    if (!address || typeof address === 'string') return reject(new Error('no loopback test port'));
    server.close((error) => error ? reject(error) : resolve(address.port));
  });
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await stopC1LiveWitnessSources({ directory: join(root, 'witness') }).catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

describe('C1 witness source ownership', () => {
  it('refuses an endpoint owned by a different run', async () => {
    const port = await firstFreePort();
    const first = mkdtempSync(join(tmpdir(), 'enclavis-c1-witness-first-'));
    const second = mkdtempSync(join(tmpdir(), 'enclavis-c1-witness-second-'));
    roots.push(first, second);
    const sources = [{ port, source: `http://127.0.0.1:${port}/mcp`, toolName: 'witness_word' }];
    await ensureC1LiveWitnessSources({ directory: join(first, 'witness'), log: join(first, 'tool-witness.jsonl'), sources });
    await expect(ensureC1LiveWitnessSources({ directory: join(second, 'witness'), log: join(second, 'tool-witness.jsonl'), sources })).rejects.toThrow('could not bind all owned endpoints');
    expect(existsSync(join(second, 'witness', 'witness.pid'))).toBe(false);
  });
});
