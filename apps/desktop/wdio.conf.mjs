import path from 'node:path';

const appBinaryPath = path.resolve(
  import.meta.dirname,
  'src-tauri/target/debug/bundle/macos/Enclavis Connect.app/Contents/MacOS/enclavis-connect-desktop'
);

export const config = {
  runner: 'local',
  specs: ['./e2e/*.e2e.mjs'],
  maxInstances: 1,
  bail: 0,
  services: [
    ['@wdio/tauri-service', { appBinaryPath, captureBackendLogs: true, logLevel: 'debug' }],
  ],
  capabilities: [
    { browserName: 'tauri', 'tauri:options': { application: appBinaryPath } },
  ],
  logLevel: 'info',
  waitforTimeout: 10000,
  connectionRetryTimeout: 90000,
  connectionRetryCount: 0,
  framework: 'mocha',
  mochaOpts: { ui: 'bdd', timeout: 90000 },
  reporters: ['spec'],
};
