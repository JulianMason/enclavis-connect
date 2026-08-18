import { execSync } from 'node:child_process';
import path from 'node:path';

const countAppInstances = () => {
  const output = execSync('ps -Ax -o comm=', { encoding: 'utf8' });
  return output.split('\n').filter(line => line.includes('enclavis-connect-desktop')).length;
};

describe('Enclavis Connect desktop status', () => {
  it('renders the healthy daemon status and indicator', async () => {
    const appPath = path.resolve(import.meta.dirname, '../src-tauri/target/debug/bundle/macos/Enclavis Connect.app');
    const before = countAppInstances();
    execSync(`/usr/bin/open -a "${appPath}"`);
    await browser.pause(2000);
    const after = countAppInstances();
    console.log(`ROUTE_A: before=${before} after=${after}`);
    if (after > before) throw new Error(`Route A failed: open -a spawned a second instance (before=${before}, after=${after})`);

    const status = await $('#daemon-status');
    await status.waitUntil(
      async () => (await status.getText()) === 'connectd is healthy',
      { timeout: 60000, timeoutMsg: '#daemon-status did not become healthy within 60s' }
    );
    expect(await status.getText()).toBe('connectd is healthy');

    const dot = await $('.dot');
    expect(await dot.getAttribute('data-indicator-state')).toBe('healthy');
  });
});
