describe('diagnostic (throwaway, not committed)', () => {
  it('captures app state under embedded webdriver', async () => {
    const state = await browser.execute(() => ({
      tauri: typeof window.__TAURI__,
      coreInvoke: typeof window.__TAURI__?.core?.invoke,
      wdioOriginalCore: typeof window.__wdio_original_core__,
      hasFocus: document.hasFocus(),
      visibility: document.visibilityState,
      statusText: document.querySelector('#daemon-status')?.textContent,
      dotState: document.querySelector('.dot')?.getAttribute('data-indicator-state'),
      location: window.location.href,
    }));
    console.log('DIAG_STATE=' + JSON.stringify(state));

    let invokeResult;
    try {
      invokeResult = await browser.executeAsync((done) => {
        if (!window.__TAURI__?.core?.invoke) { done({ error: 'no __TAURI__.core.invoke' }); return; }
        Promise.resolve(window.__TAURI__.core.invoke('connect_status'))
          .then((v) => done({ ok: true, daemonStatus: v?.product?.daemon?.status, socketTransport: v?.product?.daemon?.socketTransport }))
          .catch((e) => done({ error: String(e && e.message || e) }));
      });
    } catch (e) { invokeResult = { executeError: String(e && e.message || e) }; }
    console.log('DIAG_INVOKE=' + JSON.stringify(invokeResult));

    const probeCmd = async (name) => {
      try {
        return await browser.executeAsync((cmd, done) => {
          if (!window.__TAURI__?.core?.invoke) { done({ error: 'no __TAURI__.core.invoke' }); return; }
          Promise.resolve(window.__TAURI__.core.invoke(cmd))
            .then((v) => done({ ok: true, value: v }))
            .catch((e) => done({ error: String(e && e.message || e) }));
        }, name);
      } catch (e) { return { executeError: String(e && e.message || e) }; }
    };
    const labels = await probeCmd('plugin:wdio|list_windows');
    const states = await probeCmd('plugin:wdio|get_window_states');
    const active = await probeCmd('plugin:wdio|get_active_window_label');
    console.log('DIAG_WDIO_LIST_WINDOWS=' + JSON.stringify(labels));
    console.log('DIAG_WDIO_WINDOW_STATES=' + JSON.stringify(states));
    console.log('DIAG_WDIO_ACTIVE_LABEL=' + JSON.stringify(active));

    const reportFrame = await browser.executeAsync((done) => {
      if (!window.__TAURI__?.core?.invoke) { done({ error: 'no __TAURI__.core.invoke' }); return; }
      Promise.resolve(window.__TAURI__.core.invoke('report_rendered_frame', {
        title: 'Enclavis Connect', refreshCount: 1, indicatorState: 'unavailable',
        renderedText: 'diag probe', indicatorColor: '#888',
        status: { kind: 'unavailable', reason: 'diag probe' },
      }))
        .then(() => done({ ok: true }))
        .catch((e) => done({ error: String(e && e.message || e) }));
    });
    console.log('DIAG_REPORT_RENDERED_FRAME=' + JSON.stringify(reportFrame));
  });
});
