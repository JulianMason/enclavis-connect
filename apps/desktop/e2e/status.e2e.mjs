describe('Enclavis Connect desktop status', () => {
  it('renders the healthy daemon status and indicator', async () => {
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
