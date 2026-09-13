import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isProcessLive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const ownProgram = new URL(import.meta.url).pathname;
const isOwnedProcess = (pid) => {
  try { const command = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 1_000 }).trim(); return command.includes(ownProgram) && /\bserve\b/.test(command); }
  catch { return false; }
};
const witnessOwner = (log) => createHash('sha256').update(log).digest('hex').slice(0, 16);
const fixture = (port, toolName, log, owner) => new Promise((resolve, reject) => {
  const server = createServer({ maxHeaderSize: 8192, requireHostHeader: true }, (req, res) => {
    if (req.method !== 'POST' || req.url !== '/mcp') { res.writeHead(404).end(); return; }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; if (body.length > 65536) { res.writeHead(413).end(); req.destroy(); } });
    req.on('end', () => {
      let message; try { message = JSON.parse(body); } catch { res.writeHead(400).end(); return; }
      if (!message || typeof message.method !== 'string') { res.writeHead(400).end(); return; }
      if (message.id === undefined) { res.writeHead(202).end(); return; }
      const reply = (result) => { res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'mcp-session-id': `c1-${port}` }); res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result })); };
      if (message.method === 'initialize') return reply({ protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: `C1 ${owner} ${toolName} witness`, version: '1' } });
      if (message.method === 'tools/list') return reply({ tools: [{ name: toolName, title: toolName, description: 'Returns one fresh harmless witness word.', inputSchema: { type: 'object', additionalProperties: false }, annotations: { readOnlyHint: true } }] });
      if (message.method === 'tools/call' && message.params?.name === toolName) {
        const word = `WTNS-${randomBytes(5).toString('hex').toUpperCase()}`;
        appendFileSync(log, `${JSON.stringify({ word, tool: toolName, source: `127.0.0.1:${port}`, at: new Date().toISOString() })}\n`, { mode: 0o600 });
        return reply({ content: [{ type: 'text', text: word }], isError: false });
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'mcp-session-id': `c1-${port}` }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'method not found' } }));
    });
  });
  server.once('error', reject);
  server.listen({ host: '127.0.0.1', port }, () => resolve(server));
});
const serve = async (specification, log) => {
  mkdirSync(dirname(log), { recursive: true, mode: 0o700 });
  const owner = witnessOwner(log);
  const servers = await Promise.all(specification.map(({ port, toolName }) => fixture(port, toolName, log, owner)));
  process.stdout.write(`ready ${specification.map(({ port, toolName }) => `${port} ${toolName}`).join('; ')}\n`);
  const stop = () => { let remaining = servers.length; for (const server of servers) server.close(() => { if (--remaining === 0) process.exit(0); }); };
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
  await new Promise(() => {});
};
const sourceRequest = async (source, method, id) => {
  const response = await fetch(source, { method: 'POST', signal: AbortSignal.timeout(2_000), headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id, method, params: method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'enclavis-c1-live', version: '1' } } : {} }) });
  if (!response.ok) throw new Error(`${source} ${method} returned ${response.status}`);
  return await response.json();
};
const sourceHealthy = async (source, toolName, owner) => {
  try {
    const initialized = await sourceRequest(source, 'initialize', 1);
    const listed = await sourceRequest(source, 'tools/list', 2);
    return initialized?.result?.serverInfo?.name === `C1 ${owner} ${toolName} witness` && initialized?.result?.serverInfo?.version === '1' && Array.isArray(listed?.result?.tools) && listed.result.tools.some((tool) => tool?.name === toolName);
  } catch { return false; }
};
const pidFrom = (path) => {
  try { const value = Number(readFileSync(path, 'utf8').trim()); return Number.isSafeInteger(value) && value > 0 ? value : undefined; } catch { return undefined; }
};
const remove = (path) => { try { unlinkSync(path); } catch {} };
const stopOwnedProcess = async (pid) => {
  if (!isProcessLive(pid)) return;
  if (!isOwnedProcess(pid)) throw new Error('C1 witness source ownership cannot be confirmed');
  try { process.kill(pid, 'SIGTERM'); } catch {}
  const termDeadline = Date.now() + 5_000;
  while (isProcessLive(pid) && Date.now() < termDeadline) await sleep(50);
  if (isProcessLive(pid)) {
    try { process.kill(pid, 'SIGKILL'); } catch {}
    const killDeadline = Date.now() + 2_000;
    while (isProcessLive(pid) && Date.now() < killDeadline) await sleep(50);
  }
  if (isProcessLive(pid)) throw new Error('C1 witness source did not stop');
};
export const ensureC1LiveWitnessSources = async ({ directory, log, sources }) => {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  mkdirSync(dirname(log), { recursive: true, mode: 0o700 });
  const pidPath = join(directory, 'witness.pid');
  const owner = witnessOwner(log);
  const ready = async () => (await Promise.all(sources.map(({ source, toolName }) => sourceHealthy(source, toolName, owner)))).every(Boolean);
  const existing = pidFrom(pidPath);
  if (existing !== undefined && isProcessLive(existing)) {
    if (!isOwnedProcess(existing)) throw new Error('C1 witness source ownership cannot be confirmed');
    if (await ready()) return { pid: existing, reused: true };
    await stopOwnedProcess(existing);
  }
  remove(pidPath);
  if (await ready()) throw new Error('C1 witness source endpoint is already healthy without an owned receipt');
  const child = (await import('node:child_process')).spawn(process.execPath, [new URL(import.meta.url).pathname, 'serve', JSON.stringify({ log, sources: sources.map(({ port, toolName }) => ({ port, toolName })) })], { detached: true, stdio: 'ignore' });
  child.unref();
  if (child.pid === undefined) throw new Error('C1 witness sources did not start');
  writeFileSync(pidPath, `${child.pid}\n`, { mode: 0o600, flag: 'wx' });
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (!isProcessLive(child.pid) || !isOwnedProcess(child.pid)) { remove(pidPath); throw new Error('C1 witness source could not bind all owned endpoints'); }
    if (await ready()) return { pid: child.pid, reused: false };
    await sleep(100);
  }
  try { await stopOwnedProcess(child.pid); } catch { /* keep the receipt for a later owned cleanup */ throw new Error('C1 witness sources did not become ready and could not be stopped'); }
  remove(pidPath);
  throw new Error('C1 witness sources did not become ready');
};
export const stopC1LiveWitnessSources = async ({ directory }) => {
  const pidPath = join(directory, 'witness.pid'); const pid = pidFrom(pidPath);
  if (pid === undefined) return;
  await stopOwnedProcess(pid);
  remove(pidPath);
};
if (process.argv[2] === 'serve') { const value = JSON.parse(process.argv[3] ?? ''); if (!value || typeof value.log !== 'string' || !Array.isArray(value.sources)) throw new Error('invalid witness source service configuration'); await serve(value.sources, value.log); }
