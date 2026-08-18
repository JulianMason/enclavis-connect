import { execFileSync } from 'node:child_process';
import path from 'node:path';

const PLACEHOLDER = 'Checking connectd\u2026';

describe('Enclavis Connect desktop status', () => {
  it('renders the healthy daemon status and indicator after focus', async () => {
    const appPath = path.resolve(import.meta.dirname, '../src-tauri/target/debug/bundle/macos/Enclavis Connect.app');
    const status = await $('#daemon-status');

    // 1. Before activating: the app is unfocused and the refresh controller has
    //    not polled, so the status text is still the initial HTML placeholder.
    //    This proves the focus gate is genuinely closed. If the text is already
    //    healthy the test is not testing what it claims, so it fails loudly.
    const focusedBefore = await browser.execute(() => document.hasFocus());
    if (focusedBefore) throw new Error('window was already focused before activation; focus gate is not being tested');

    const textBefore = await status.getText();
    if (textBefore !== PLACEHOLDER) throw new Error(`#daemon-status was "${textBefore}" before activation, expected "${PLACEHOLDER}"; the app may have refreshed while unfocused`);

    // 2. Activate with execFileSync (no shell, no string interpolation).
    execFileSync('/usr/bin/open', ['-a', appPath]);

    // 3. Poll, with a bounded timeout, until the window reports focus. Reading
    //    hasFocus() is legitimate; only overriding it would be faking.
    await browser.waitUntil(
      async () => browser.execute(() => document.hasFocus()),
      { timeout: 10000, timeoutMsg: 'window did not report document.hasFocus() within 10s of open -a' },
    );

    // 4. Assert the healthy text and indicator now that the refresh loop has run.
    await status.waitUntil(
      async () => (await status.getText()) === 'connectd is healthy',
      { timeout: 60000, timeoutMsg: '#daemon-status did not become healthy within 60s' },
    );
    expect(await status.getText()).toBe('connectd is healthy');

    const dot = await $('.dot');
    expect(await dot.getAttribute('data-indicator-state')).toBe('healthy');
  });
});
