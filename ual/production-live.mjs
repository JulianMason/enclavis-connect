// Standalone: registration is per OS account, not per scratch HOME. Never discover
// or launch this from the ordinary UAL runner. See docs/release/install.md.
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { createReadStream, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { networkInterfaces, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";

const { platform, arch } = process;
const mac = platform === "darwin", win = platform === "win32";
const [mode, nonce, pin] = process.argv.slice(2);
const hex = /^[0-9a-f]{64}$/;
const check = (ok, message) => { if (!ok) throw new Error(message); };
// Compare the independently pinned releases before any registration or installation.
const older = (before, after) => {
  const parse = version => {
    const parts = typeof version === "string" && version.length <= 128 && /^(\d+)\.(\d+)\.(\d+)(?:-([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*))?$/.exec(version);
    if (!parts) throw new Error("Invalid release version");
    return [...parts.slice(1, 4), ...(parts[4]?.split(".") ?? [])].map(part => {
      check(!/^0\d+$/.test(part), "Noncanonical release version");
      return /^\d+$/.test(part) ? BigInt(part) : part;
    });
  };
  const a = parse(before), b = parse(after);
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return typeof a[i] === typeof b[i] ? a[i] < b[i] : typeof a[i] === "bigint";
  }
  return a.length > 3 && (b.length === 3 || a.length < b.length);
};
const hash = async (file) => {
  check(lstatSync(file).isFile() && realpathSync(file) === file, "Expected a physical release file");
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest("hex");
};
let report, step = "guard";
const record = (name, facts = {}) => {
  const line = JSON.stringify({ at: new Date().toISOString(), platform, arch, mode, name, ...facts }) + "\n";
  writeFileSync(report, line, { mode: 0o600, flag: "a", flush: true });
  process.stdout.write(line);
};

async function main() {
  check(process.argv.length === 5 && process.execArgv.length === 0 && !process.env.NODE_OPTIONS && !process.env.NODE_PATH && ["service", "desktop", "observe-update"].includes(mode) && /^[0-9a-f]{32}$/.test(nonce) && hex.test(pin) && process.env.UAL_M9_DISPOSABLE === nonce,
    "REFUSED: requires an explicitly scoped offline disposable VM run");
  check(process.version === "v24.19.0" && ["darwin", "linux", "win32"].includes(platform) && (arch === "x64" || !win && arch === "arm64") && (!win || mode === "service") && (mode !== "observe-update" || mac && arch === "arm64"), "Wrong runtime or platform");
  const user = userInfo();
  check(user.username === "m9ual" && user.uid !== 0 && user.homedir === join(win ? "C:\\Users" : mac ? "/Users" : "/home", "m9ual"), "Not the disposable test account");
  const offline = () => {
    const interfaces = Object.entries(networkInterfaces()).flatMap(([name, addresses]) => (addresses ?? []).map(nic => ({ name, nic })));
    // Darwin also assigns fe80::1 to its loopback device. Never admit a link-local address on another interface.
    return interfaces.some(({ nic }) => nic.address === "127.0.0.1") && interfaces.every(({ name, nic }) => nic.internal &&
      (nic.address === "::1" || /^127\./.test(nic.address) || mac && name === "lo0" && nic.address === "fe80::1"));
  };
  check(offline(), "Disconnect all external network interfaces");
  const home = user.homedir, root = join(home, "m9"), input = join(root, "input"), work = join(root, "run");
  const spec = join(input, "run.json");
  check([home,root,input].every(dir => lstatSync(dir).isDirectory() && realpathSync(dir) === dir && (win || lstatSync(dir).uid === user.uid && !(lstatSync(dir).mode & 0o022))), "Unsafe run directory");
  check(lstatSync(spec).isFile() && realpathSync(spec) === spec && lstatSync(spec).size <= 16384, "Expected a physical run manifest");
  const bytes = readFileSync(spec);
  check(createHash("sha256").update(bytes).digest("hex") === pin, "Run manifest does not match the independent pin");
  const run = JSON.parse(bytes.toString("utf8"));
  check(run.nonce === nonce && run.mode === mode && run.target === `${platform}-${arch}` && run.disposable === true && Number.isSafeInteger(run.expires) && run.expires > Date.now() && run.expires <= Date.now() + 3600000, "Wrong or expired run scope");
  check(await hash(fileURLToPath(import.meta.url)) === run.journey, "Journey hash mismatch");
  const versions = [run.before, run.after];
  const migration = mode === "service" && run.schemaCompatible === false;
  check(run.resetAfterRemoval === undefined || mode === "service" && run.resetAfterRemoval === true, "Unexpected reset scope");
  check(older(run.before, run.after) && (run.schemaCompatible === true || migration), "Two scoped releases in upgrade order required");
  if (mode === "service") check(Array.isArray(run.schemas) && run.schemas.length === 2 && run.schemas.every(s => Number.isSafeInteger(s) && s > 0) && (migration ? run.schemas[1] > run.schemas[0] : run.schemas[1] === run.schemas[0]), "Pin both release schemas");
  const pair = list => Array.isArray(list) && list.length === 2 && list.every(x => typeof x === "string" && hex.test(x)) && list[0] !== list[1];
  check(mode === "service" ? pair(run.archives) && pair(run.daemons) : pair(run.outputs) && (!mac || pair(run.codeHashes)), "Expected independent artifact pins");
  const scenarios = { applied: "applied", "settings-switch": "applied", replay: "applied", "wrong-version": "rolled_back", occupied: "occupied", "exchange-refused": "exchange-refused", interrupted: "quarantined", substitute: "quarantined", damaged: "quarantined", unrelated: "quarantined", denied: "unchanged", expired: "unchanged", "wrong-digest": "unchanged", altered: "unchanged", "wrong-signer": "unchanged" };
  if (mode === "observe-update") {
    check(typeof run.scenario === "string" && Object.hasOwn(scenarios, run.scenario) && scenarios[run.scenario] === run.outcome && hex.test(run.feedManifest) && hex.test(run.feedArtifact), "Missing scenario or feed pins");
    const manifest = join(input, "latest.json");
    check(lstatSync(manifest).isFile() && realpathSync(manifest) === manifest && lstatSync(manifest).size <= 65536, "Unsafe or oversize feed");
    const feedBytes = readFileSync(manifest);
    check(createHash("sha256").update(feedBytes).digest("hex") === run.feedManifest && await hash(join(input,"update.dmg")) === run.feedArtifact, "Feed files differ from independent pins");
    const feed = JSON.parse(feedBytes.toString("utf8"));
    const item = feed.platforms?.["darwin-aarch64"];
    check(feed.schema === "ConnectUpdaterManifestV1" && feed.version === run.after && item?.artifact_sha256 === run.feedArtifact && typeof item.signature === "string", "Wrong production feed");
    const httpsUrl = value => {
      check(typeof value === "string" && /^https:\/\//i.test(value) && URL.canParse(value), "Expected an absolute HTTPS feed URL");
      const url = new URL(value);
      check(url.protocol === "https:" && !url.username && !url.password && !url.hash, "Unexpected production feed URL");
      return url;
    };
    // The release pins the manifest address independently of the download it names.
    check(httpsUrl(run.feedManifestUrl).host === httpsUrl(item.url).host, "Download host differs from the pinned production feed");
  }
  const data = join(work, "data");
  const socket = join(data, "connectd.sock"), apps = join(work, "Applications");
  const app = join(apps, mac ? "Enclavis Connect.app" : "Enclavis-Connect.AppImage");
  const daemon = (path) => join(path, "Contents", "MacOS", "connectd");
  const identity = path => { const s = lstatSync(path, { bigint: true }); check(!s.isSymbolicLink() && s.ino > 0n, "Expected physical installation or database"); return `${s.dev}:${s.ino}`; };
  const databaseIdentity = file => {
    const stat = lstatSync(file);
    check(stat.isFile() && stat.nlink === 1 && stat.size > 0, "Missing or aliased database");
    return identity(file);
  };
  const absent = path => !lstatSync(path, { throwIfNoEntry: false });
  const env = { HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_SOCKET: socket,
    ENCLAVIS_CONNECT_INSTALL_DIR: apps, ENCLAVIS_CONNECT_NO_OPEN: "1", TMPDIR: work, XDG_DATA_HOME: join(work, "xdg") };
  if (win) Object.assign(env, { USERPROFILE: home, LOCALAPPDATA: join(home,"AppData","Local"), SystemRoot: "C:\\Windows", PATH: "C:\\Windows\\System32;C:\\Windows", TEMP: work, TMP: work });
  if (mac) env.ENCLAVIS_CONNECT_LAUNCH_LABEL = `com.enclavis.connect.test.m9-${nonce}`;
  if (platform === "linux") {
    env.XDG_RUNTIME_DIR = `/run/user/${user.uid}`;
    env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${env.XDG_RUNTIME_DIR}/bus`;
  }
  const unit = join(home, ".config", "systemd", "user", "enclavis-connect.service");
  const guard = () => check(Date.now() < run.expires && offline() && lstatSync(spec).isFile() && realpathSync(spec) === spec && lstatSync(spec).size <= 16384 && createHash("sha256").update(readFileSync(spec)).digest("hex") === pin, "Run expired, changed or connected");
  const exec = (bin, args, extra = {}) => {
    guard();
    const output = execFileSync(bin, args, { env: { ...env, ...extra }, cwd: work, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: Math.max(1, Math.min(210000, run.expires - Date.now())), windowsHide: true }).trim();
    guard();
    return output;
  };
  guard();
  mkdirSync(work, { mode: 0o700 }); // nonrecursive and exclusive, including for a stale symlink
  report = join(work, "evidence.jsonl");
  record("scope", { pin, journey: run.journey, versions });
  step = "preflight";
  const powershell = script => exec("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference = 'Stop'; " + script]);
  const registry = () => powershell(String.raw`$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\Run'); if ($key -and $key.GetValueNames() -contains 'Enclavis Connect') { if ($key.GetValueKind('Enclavis Connect') -ne 'String') { throw 'Wrong registry type' }; Write-Output ('REG_SZ ' + $key.GetValue('Enclavis Connect')) }`);
  const registered = () => platform === "linux" && /^enclavis-connect\.service\s/m.test(exec("/usr/bin/systemctl", ["--user", "list-unit-files", "--no-legend", "--no-pager", "--plain"]));
  const plist = join(home, "Library", "LaunchAgents", `${env.ENCLAVIS_CONNECT_LAUNCH_LABEL}.plist`);
  if (win) check(powershell("[Security.Principal.WindowsIdentity]::GetCurrent().Groups.Value -contains 'S-1-5-32-544'") === "False" && !registry() && !lstatSync(join(home, "AppData", "Local", "Enclavis Connect"), { throwIfNoEntry: false }), "Administrator, existing Run value or data");
  if (mac) check(!/\badmin\b/.test(exec("/usr/bin/id", ["-Gn"])) && !lstatSync(plist, { throwIfNoEntry: false }) && !lstatSync(join(home,"Library","LaunchAgents","com.enclavis.connect.connectd.plist"), { throwIfNoEntry: false }) && !lstatSync(join(home,"Library","Application Support","Enclavis Connect"), { throwIfNoEntry: false }) && !/\bcom\.enclavis\.connect\.(connectd|test\.)/.test(exec("/bin/launchctl", ["list"])), "Administrator, existing LaunchAgent or data");
  if (platform === "linux") check(!/\b(root|sudo|wheel|admin)\b/.test(exec("/usr/bin/id", ["-Gn"])) && !lstatSync(unit, { throwIfNoEntry: false }) && !lstatSync(`${unit}.previous`, { throwIfNoEntry: false }) && !lstatSync(join(home,".local","share","enclavis-connect"), { throwIfNoEntry: false }) && !registered() && !exec("/usr/bin/systemctl", ["--user", "list-units", "--all", "--no-legend", "--no-pager", "enclavis-connect.service"]), "Administrator, existing unit or data");
  const health = (socketPath = socket) => new Promise((resolve, reject) => {
    guard();
    if (win) {
      socketPath = readFileSync(socket, "utf8").trim();
      check(/^\\\\\.\\pipe\\enclavis-connect-[0-9a-f]{32}$/.test(socketPath), "Unexpected Windows pipe");
    }
    const req = request({ socketPath, path: "/v1/health", timeout: 4000, agent: false }, res => {
      let body = "";
      res.on("data", chunk => { body += chunk; if (body.length > 4096) req.destroy(new Error("Oversize health")); });
      res.on("error", reject);
      res.on("end", () => { try { check(res.statusCode === 200, "Health failed"); resolve(JSON.parse(body)); } catch (error) { reject(error); } });
    });
    const timer = setTimeout(() => req.destroy(new Error("Health deadline")), 5000);
    req.once("close", () => { clearTimeout(timer); reject(new Error("Health closed without response")); }).on("error", reject).on("timeout", () => req.destroy(new Error("Health deadline"))).end();
  });
  if (mode === "service") {
    if (mac) env.ENCLAVIS_CONNECT_HEADLESS = "on";
    const programs = [];
    for (const [i, version] of versions.entries()) {
      const name = `enclavis-connect-${version}-${run.target}`;
      const archive = join(input, `${name}.${win ? "zip" : "tar.gz"}`);
      check(await hash(archive) === run.archives[i], "Unverified release archive");
      const tar = win ? "C:\\Windows\\System32\\tar.exe" : "/usr/bin/tar";
      const entries = exec(tar, ["-tf", archive]).split(/\r?\n/);
      check(entries.every(entry => entry.startsWith(`${name}/`) && !entry.includes("..") && !/[\\:]/.test(entry)), "Unexpected archive layout");
      exec(tar, ["-xf", archive, "-C", work]);
      const bin = join(work, name, win ? "connectd.exe" : "connectd");
      check(await hash(bin) === run.daemons[i] && exec(bin, ["lifecycle", "version"]) === version && exec(bin, ["owner", "--version"]) === version, "Packaged version mismatch");
      programs.push(bin);
      record("verified-package", { version, archive: run.archives[i], daemon: run.daemons[i] });
    }
    const command = (i, ...args) => exec(programs[i], ["owner", ...(!mac ? ["service"] : []), ...args]);
    let prior, db;
    const priorPid = () => prior?.processId;
    const verify = async (i) => {
      let state;
      for (const until = Math.min(run.expires, Date.now() + 30000); Date.now() < until; await wait(250)) {
        state = await health().catch(() => undefined);
        if (state && state.startedAt !== prior?.startedAt) break;
      }
      check(state && typeof state.startedAt === "string", "Service not ready");
      check(state.schema === "ConnectHealthV1" && state.status === "running" && state.version === versions[i] && Number.isSafeInteger(state.processId) && state.processId > 0 && (!prior || prior.startedAt !== state.startedAt && prior.processId !== state.processId), "Stale service");
      const status = JSON.parse(exec(programs[i], ["owner", "status"]));
      check(status.database?.owner === "connectd" && status.database.schemaVersion === run.schemas[i] && status.product?.daemon?.diagnostics?.version === state.version, "Owner status failed");
      if (win) {
        check(registry() === `REG_SZ "${programs[i]}" "owner" "service" "start" "--registered" "${data}" "${socket}" "" ""`, "Run command mismatch");
        check(Number.isSafeInteger(state.processId) && powershell(`(Get-Process -Id ${state.processId}).Path`) === programs[i], "Wrong Windows service executable");
      }
      if (mac) {
        const list = JSON.parse(exec(programs[1], ["lifecycle", "versions"]));
        const job = exec("/bin/launchctl", ["print", `gui/${user.uid}/${env.ENCLAVIS_CONNECT_LAUNCH_LABEL}`]);
        check(Number(/^\s*pid = (\d+)\s*$/m.exec(job)?.[1]) === state.processId, "LaunchAgent PID mismatch");
        const helper = join(data, "runtime", versions[i], "Enclavis Connect");
        const registration = readFileSync(plist, "utf8");
        check(list.current === versions[i] && !existsSync(join(data,"runtime","switching.json")) && registration.includes("<key>ENCLAVIS_CONNECT_HEADLESS</key><string>on</string>") && registration.includes(`<key>ProgramArguments</key><array><string>${helper}</string></array>`) && await hash(helper) === run.daemons[i], "Active helper mismatch");
      }
      if (platform === "linux") check(!existsSync(`${unit}.previous`) && readFileSync(unit, "utf8").includes(`ExecStart="${programs[i]}"`) && exec("/usr/bin/systemctl", ["--user", "is-enabled", "enclavis-connect.service"]) === "enabled" && Number(exec("/usr/bin/systemctl", ["--user", "show", "-p", "MainPID", "--value", "enclavis-connect.service"])) === state.processId && await hash(realpathSync(`/proc/${state.processId}/exe`)) === run.daemons[i], "systemd registration mismatch");
      const current = databaseIdentity(join(data, "connect.sqlite"));
      check(!db || db === current, "Data file replaced");
      db = current;
      prior = state;
      record(step, { version: state.version, pid: state.processId, started: state.startedAt, db, schema: status.database.schemaVersion });
    };
    step = "fresh-install"; command(0, "install"); await verify(0);
    step = "restart"; command(0, "restart"); await verify(0);
    const registration = () => win ? registry() : readFileSync(mac ? plist : unit, "utf8");
    step = "stop-start"; command(0, "stop"); check(!existsSync(socket), "Retained socket after stop");
    step = "occupied-socket-refused";
    const initial = registration();
    guard();
    writeFileSync(socket, nonce, { flag: "wx", mode: 0o600 });
    const sentinel = lstatSync(socket, { bigint: true });
    let occupied = false;
    try { command(0, "start"); }
    catch (error) { occupied = error.status === 1 && String(error.stderr).includes("socket path is occupied"); }
    guard();
    check(occupied && initial === registration() && lstatSync(socket, { bigint: true }).ino === sentinel.ino && readFileSync(socket, "utf8") === nonce, "Replaced a non-socket or changed registration");
    renameSync(socket, join(work, "foreign-file")); record(step);
    step = "redirected-log-refused";
    const log = join(data, "connectd.error.log"), savedLog = join(work, "stopped.error.log"), foreign = join(work, "foreign-file");
    guard();
    check(lstatSync(log).isFile() && lstatSync(log).nlink === 1 && absent(savedLog), "Unexpected service log");
    renameSync(log, savedLog);
    linkSync(foreign, log);
    let redirected = false;
    try { command(0, "start"); }
    catch (error) { redirected = error.status === 1 && String(error.stderr).includes("existing Connect service logs"); }
    guard();
    check(redirected && absent(socket) && registration() === initial && identity(log) === identity(foreign) && readFileSync(foreign, "utf8") === nonce, "Redirected log modified or service started");
    unlinkSync(log); renameSync(savedLog, log); record(step);
    const liveDb = join(data, "connect.sqlite");
    for (const [name, source, alias] of [
      ["aliased-database-refused", liveDb, join(work, "second-name.sqlite")],
      ["redirected-owner-journal-refused", foreign, join(data, "connectd-owner.sqlite-journal")],
      ["redirected-lifecycle-journal-refused", foreign, join(data, "connectd-lifecycle.sqlite-journal")],
    ]) {
      step = name;
      guard(); linkSync(source, alias);
      let aliased = false;
      try { command(0, "start"); }
      catch (error) { aliased = error.status === 1 && String(error.stderr).includes("Check the Connect database files"); }
      guard();
      check(aliased && absent(socket) && registration() === initial && identity(alias) === identity(source) && identity(liveDb) === db && readFileSync(foreign, "utf8") === nonce, "Aliased database or journal accepted or replaced");
      if (source === liveDb) {
        let blocked = false;
        try { exec(programs[0], ["owner", "reset", "--apply"]); }
        catch (error) { blocked = error.status === 1 && String(error.stderr).includes("Check the Connect database files"); }
        check(blocked && absent(join(data,"backups")) && identity(alias) === db && identity(liveDb) === db && registration() === initial, "Reset moved aliased data");
        record("unsafe-reset-refused", { db });
      }
      guard();
      unlinkSync(alias); record(step, { db });
    }
    const target = join(work, "foreign-backups"), backups = join(data, "backups");
    step = "foreign-reset-refused";
    let foreignBlocked = false;
    try { exec(programs[0], ["owner", "reset", "--apply"], { ENCLAVIS_CONNECT_DATABASE: foreign }); }
    catch (error) { foreignBlocked = error.status === 1 && String(error.stderr).includes("could not verify this database"); }
    guard();
    check(foreignBlocked && absent(backups) && absent(join(data,"reset-pending")) && readFileSync(foreign, "utf8") === nonce && databaseIdentity(liveDb) === db && registration() === initial, "Reset touched an unrelated file");
    record(step, { db });
    step = "redirected-backup-refused";
    guard();
    mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, backups, win ? "junction" : "dir");
    let blocked = false;
    try { exec(programs[0], ["owner", "reset", "--apply"]); }
    catch (error) { blocked = error.status === 1 && String(error.stderr).includes("Check the Connect backup folder"); }
    guard();
    check(blocked && lstatSync(backups).isSymbolicLink() && realpathSync(backups) === target && !readdirSync(target).length && absent(join(data,"reset-pending")) && databaseIdentity(liveDb) === db && registration() === initial, "Reset wrote through a redirected backup folder");
    unlinkSync(backups); record(step, { db });
    step = "stop-start"; command(0, "start"); await verify(0);
    if (win) {
      step = "registered-start";
      command(0, "stop");
      const staleData = join(work, "stale");
      let rejected = false;
      try { exec(programs[0], ["owner", "service", "start", "--registered", staleData, socket, "", ""]); }
      catch (error) { rejected = error.status === 1 && String(error.stderr).includes("registered Connect command has changed"); }
      check(rejected && !existsSync(staleData) && !existsSync(socket), "Stale registration claimed data or started the service");
      record("stale-sign-in-refused");
      exec(programs[0], ["owner", "service", "start", "--registered", data, socket, "", ""], { ENCLAVIS_CONNECT_DATA_DIR: undefined, ENCLAVIS_CONNECT_SOCKET: undefined });
      await verify(0);
      step = "running-upgrade-refused";
      const saved = registry();
      let refused = false;
      try { command(1, "install"); } catch (error) { refused = error.status === 1 && String(error.stderr).includes("Stop the running"); }
      check(refused && saved === registry() && (await health()).processId === priorPid(), "Running registration changed");
      record(step);
      command(0, "stop");
    }
    step = "upgrade";
    const upgrade = command(1, "install");
    if (win) {
      check(/Previous Connect sign-in disabled\.[\s\S]+Connect starts when you sign in/.test(upgrade), "No sign-in change reported");
      record("sign-in-change-reported");
    }
    await verify(1);
    if (mac && !migration) {
      step = "stale-rollback-refused";
      let stale = false;
      try { command(1, "upgrade", "--rollback", run.after); }
      catch (error) { stale = error.status === 1 && String(error.stderr).includes("saved Connect versions changed"); }
      check(stale && (await health()).processId === priorPid(), "Stale rollback was not refused");
      record(step);
      step = "incomplete-rollback-refused";
      const conductor = join(data, "runtime", run.before, "conductor-runtime.cjs");
      const aside = join(work, "kept-conductor.cjs");
      guard(); renameSync(conductor, aside);
      let refused = false;
      try { command(1, "upgrade", "--rollback"); }
      catch (error) { refused = error.status === 1; }
      finally { renameSync(aside, conductor); }
      check(refused && (await health()).processId === priorPid() && JSON.parse(exec(programs[1], ["lifecycle", "versions"])).current === run.after, "Incomplete build was selected");
      record(step);
    }
    const selected = migration ? 1 : 0;
    if (migration) {
      step = "incompatible-rollback-refused";
      const saved = registration();
      let refused = false;
      try { if (mac) command(1, "upgrade", "--rollback"); else command(0, "install"); }
      catch (error) { refused = error.status === 1 && /cannot read (it|the current database)/.test(String(error.stderr)); }
      const still = await health();
      check(refused && registration() === saved && still.processId === priorPid() && still.version === run.after, "Unsafe downgrade or changed registration");
      record(step, { version: still.version, pid: still.processId });
      if (win) {
        step = "stopped-incompatible-install-refused";
        command(1, "stop");
        let blocked = false;
        try { command(0, "install"); }
        catch (error) { blocked = error.status === 1 && String(error.stderr).includes("cannot read the current database"); }
        check(blocked && registration() === saved && absent(socket) && databaseIdentity(join(data, "connect.sqlite")) === db, "A stopped downgrade changed sign-in or data");
        record(step, { db });
        step = "post-refusal-start"; command(1, "start"); await verify(1);
      }
      step = "post-refusal-restart"; command(1,"restart"); await verify(1);
    } else {
      step = "rollback";
      if (mac) command(1, "upgrade", "--rollback", run.before);
      else { command(1, "stop"); command(0, "install"); }
      await verify(0);
      if (mac) {
        step = "selected-version-restart"; command(1, "restart"); await verify(0);
        step = "stopped-switch"; command(1, "stop"); command(1, "upgrade", "--rollback", run.after);
        check(!existsSync(socket) && JSON.parse(exec(programs[1], ["lifecycle", "versions"])).current === run.after, "Stopped switch changed service state");
        command(1, "upgrade", "--rollback", run.before);
        check(!existsSync(socket), "Stopped rollback started the service");
        command(1, "start"); await verify(0);
      }
    }
    step = "preserve"; command(selected, "stop"); command(selected, "uninstall", ...(mac ? ["--preserve"] : []));
    const removed = () => {
      check(databaseIdentity(join(data, "connect.sqlite")) === db, "Preserve changed database identity");
      check(absent(socket) && (!win || !registry()) && (!mac || absent(plist) && !exec("/bin/launchctl", ["list"]).includes(env.ENCLAVIS_CONNECT_LAUNCH_LABEL)) && (platform !== "linux" || absent(unit) && absent(`${unit}.previous`) && !registered()), "Service or registration retained");
    };
    removed();
    record(step, { db });
    step = "reinstall"; command(selected, "install"); await verify(selected);
    step = "cleanup"; command(selected, "uninstall", ...(mac ? ["--preserve"] : []));
    removed();
    record(step, { db });
    if (run.resetAfterRemoval === true) {
      step = "reset-preview";
      const pending = join(data, "reset-pending");
      const preview = exec(programs[selected], ["owner", "reset"]);
      check(preview.includes("Nothing was moved.") && preview.includes("  connect.sqlite") && absent(backups) && absent(pending), "Reset preview changed the installation");
      removed(); record(step, { db });
      step = "reset-backup";
      const result = exec(programs[selected], ["owner", "reset", "--apply"]);
      const names = readdirSync(backups);
      check(lstatSync(backups).isDirectory() && names.length === 1 && /^\d{8}T\d{6}Z-[a-zA-Z0-9]{6}$/.test(names[0]), "Expected one exclusive backup");
      const dir = join(backups, names[0]), saved = join(dir, "connect.sqlite");
      check(realpathSync(dir) === dir && lstatSync(dir).isDirectory() && result.startsWith(`Moved your Connect data to ${dir}\n`) && databaseIdentity(saved) === db && absent(pending) && absent(socket), "Reset did not preserve the database");
      const parts = ["connect.sqlite", "connect.sqlite-wal", "connect.sqlite-shm", "connect.sqlite-journal", "agents", "artifacts", "room-wake", "tool-data"];
      check(parts.every(name => absent(join(data, name))) && readdirSync(dir).every(name => parts.includes(name)), "Partial reset");
      guard();
      const copy = new DatabaseSync(saved, { readOnly: true });
      try {
        check(copy.prepare("PRAGMA application_id").get()?.application_id === 0x45434f4e && copy.prepare("PRAGMA user_version").get()?.user_version === run.schemas[selected] && copy.prepare("PRAGMA quick_check").get()?.quick_check === "ok", "Reset backup failed verification");
      } finally { copy.close(); }
      check(databaseIdentity(saved) === db && absent(liveDb), "Backup changed during verification");
      record(step, { db, schema: run.schemas[selected] });
    }
  } else {
    const script = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "install.sh");
    check(await hash(script) === run.installer, "Installer mismatch");
    const verify = async (path, i) => {
      if (mac) {
        exec("/usr/bin/codesign", ["--verify", "--deep", "--strict", path]);
        guard();
        const info = spawnSync("/usr/bin/codesign", ["-d", "-vvvv", path], { env, cwd: work, encoding: "utf8", timeout: Math.min(10000, Math.max(1,run.expires - Date.now())) });
        check(info.status === 0 && /^CandidateCDHashFull sha256=([0-9a-f]{64})$/m.exec(info.stderr)?.[1] === run.codeHashes[i], "Unexpected signed app");
        check(exec("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", join(path, "Contents", "Info.plist")]) === versions[i], "Wrong app version");
      }
      check(await hash(mac ? daemon(path) : path) === run.outputs[i], "Installed digest mismatch");
    };
    const install = i => {
      check(Number.isInteger(run.port) && run.port > 1023 && run.port < 65536, "Local mirror required");
      return exec("/bin/sh", [script], { ENCLAVIS_CONNECT_RELEASE_BASE: `http://127.0.0.1:${run.port}/${i}` });
    };
    step = "fresh-install"; install(0); await verify(app, 0);
    const original = identity(app);
    record(step, { original, sha256: run.outputs[0] });
    if (mode === "desktop") {
      for (const { index, label, reason } of [
        { index: 2, label: "bad-checksum", reason: /does not match the release checksum/ },
        { index: 3, label: "bad-signature", reason: /not signed with the Enclavis release key/ },
        { index: 4, label: "interrupted-download", reason: /download of .* stopped/ },
      ]) {
        step = label;
        let rejected = false;
        try { install(index); } catch (error) { rejected = error.status === 1 && reason.test(String(error.stderr)); }
        check(rejected && identity(app) === original, "Rejected download did not preserve install");
        await verify(app, 0); record(step);
      }
      step = "upgrade"; install(1); await verify(app, 1);
      const prior = readdirSync(apps).filter(n => n.startsWith(".enclavis-install.")).map(n => join(apps, n, mac ? "Enclavis Connect.app" : "previous.AppImage")).find(path => existsSync(path) && identity(path) === original);
      check(prior && identity(app) !== original, "Previous installation not retained");
      await verify(prior, 0); record(step, { sha256: run.outputs[1], previous: original });
      const menu = join(env.XDG_DATA_HOME, "applications", "enclavis-connect.desktop");
      if (!mac) { guard(); renameSync(menu, join(work, "first.desktop")); }
      step = "repeat"; const installed = identity(app); install(1); await verify(app, 1);
      if (!mac) check(readFileSync(menu, "utf8").includes(`Exec="${app}"\n`), "Menu was not repaired");
      check(installed === identity(app), "Repeat changed the app"); record(step);
      step = "installer-rollback"; install(0); await verify(app, 0);
      const newer = readdirSync(apps).filter(n => n.startsWith(".enclavis-install.")).map(n => join(apps, n, mac ? "Enclavis Connect.app" : "previous.AppImage")).find(path => existsSync(path) && identity(path) === installed);
      check(newer && identity(app) !== installed && identity(prior) === original, "Rollback lost a retained installation");
      await verify(newer, 1); await verify(prior, 0); record(step, { installed: identity(app), previous: installed });
    } else {
      // The authorized operator uses the actual signed window. This observer
      // never sends a decision, takes a seat or reads a key or database row.
      step = "observe-update";
      const folder = join(home, "Library", "Application Support", "Enclavis Connect", "updates");
      check(!existsSync(dirname(folder)), "Existing Connect data");
      record("waiting-for-window", { scenario: run.scenario, expected: run.outcome });
      const deadline = run.expires;
      const liveSocket = join(dirname(folder), "connectd.sock"), db = join(dirname(folder), "connect.sqlite");
      const running = async (version) => {
        while (Date.now() < deadline) {
          guard();
          const state = await health(liveSocket).catch(() => undefined);
          if (state?.schema === "ConnectHealthV1" && state.status === "running" && state.version === version && typeof state.startedAt === "string" && Number.isSafeInteger(state.processId) && state.processId > 0) return state;
          await wait(500);
        }
        throw new Error("No matching live service");
      };
      const windowPid = () => {
        const executable = join(app,"Contents","MacOS","enclavis-connect-desktop");
        const ids = exec("/usr/sbin/lsof", ["-nP", "-a", "-u", user.username, "-d", "txt", "-Fp", "--", executable]).split("\n").filter(line => /^p[1-9]\d*$/.test(line));
        check(ids.length === 1, "Expected a single window running the installed executable");
        return Number(ids[0].slice(1));
      };
      const before = await running(run.before), database = databaseIdentity(db), firstWindow = windowPid();
      const snapshot = path => {
        guard();
        const id = databaseIdentity(path);
        check(id !== database && realpathSync(path) === path && ["-journal", "-wal", "-shm"].every(s => absent(path + s)), "Unexpected snapshot file");
        const copy = new DatabaseSync(path, { readOnly: true });
        try {
          const schema = copy.prepare("PRAGMA user_version").get()?.user_version;
          check(copy.prepare("PRAGMA application_id").get()?.application_id === 0x45434f4e && typeof schema === "number" && schema > 0 && copy.prepare("PRAGMA quick_check").get()?.quick_check === "ok" && databaseIdentity(path) === id, "Invalid Connect snapshot");
          record("verified-snapshot", { id, schema, bytes: lstatSync(path).size });
        } finally { copy.close(); }
        guard();
        return id;
      };
      const readRecord = path => {
        const file = lstatSync(path);
        check(file.isFile() && file.nlink === 1 && file.size <= 4096 && realpathSync(path) === path, "Unexpected update record");
        return JSON.parse(readFileSync(path, "utf8"));
      };
      const runtime = join(dirname(folder), "runtime");
      const checkService = async (state, i) => {
        // The first health reply precedes the lifecycle command's final journal removal.
        const journal = join(runtime,"switching.json");
        const until = Math.min(deadline, Date.now() + 30000);
        while (lstatSync(journal, { throwIfNoEntry: false }) && Date.now() < until) { guard(); await wait(250); }
        const job = exec("/bin/launchctl", ["print", `gui/${user.uid}/com.enclavis.connect.connectd`]);
        check(Number(/^\s*pid = (\d+)\s*$/m.exec(job)?.[1]) === state.processId, "Wrong window service");
        const helper = join(versions[i], "Enclavis Connect");
        check(readlinkSync(join(runtime,"connectd")) === helper && await hash(join(runtime,helper)) === run.outputs[i] && !lstatSync(journal, { throwIfNoEntry: false }), "Unexpected selected helper or pending switch");
        const confirmed = await health(liveSocket);
        check(confirmed.processId === state.processId && confirmed.startedAt === state.startedAt && confirmed.version === versions[i] && databaseIdentity(db) === database, "Activation changed before verification");
      };
      await checkService(before, 0);
      const readyAt = Date.now();
      record("ready-for-check", { pid: before.processId, windowPid: firstWindow, database, readyAt });
      const capture = async (name, expected, since, until) => {
        const file = join(work, name);
        const info = lstatSync(file);
        check(info.isFile() && info.size > 1024 && info.size <= 32 * 1024 * 1024 && info.mtimeMs >= since && info.mtimeMs <= until + 1 && hex.test(expected) && await hash(file) === expected, "Missing or stale capture");
        check(readFileSync(file).subarray(0, 8).toString("hex") === "89504e470d0a1a0a", "Expected PNG");
      };
      // Require the real updater's branch and terminal status, not a filename or operator claim.
      const attemptId = id => createHash("sha256").update(id).digest("hex");
      const verifyEvents = at => {
        const log = join(dirname(folder), "connectd.error.log");
        check(lstatSync(log).isFile() && realpathSync(log) === log && lstatSync(log).size < 16 * 1024 * 1024, "Missing or oversize service log");
        const events = readFileSync(log, "utf8").split("\n").flatMap(line => {
          const body = line.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, "");
          if (!body.startsWith('{"event":"connect_update",')) return [];
          const event = JSON.parse(body);
          return event.pid === before.processId && event.at >= readyAt ? [event] : [];
        });
        const first = events[0];
        check(first && hex.test(first.attempt) && first.manifest === run.feedManifest && first.artifact === run.feedArtifact && events.every((e, i) => Number.isSafeInteger(e.at) && e.at <= at && (!i || e.at >= events[i-1].at) && e.attempt === first.attempt), "Missing, nonproduction or mixed updater attempts");
        const ready = "ready:ready", exchanged = "exchanged", failed = "finished:failed";
        const branches = {
          applied: [ready, exchanged, "finished:applied"], "settings-switch": [ready, exchanged, "finished:applied"], replay: [ready, exchanged, "finished:applied", "replay:applied"],
          "wrong-version": [ready, exchanged, "wrong-version", "finished:rolled_back"],
          occupied: [ready, "occupied", failed], "exchange-refused": [ready, "exchange-refused", failed],
          interrupted: [ready, exchanged], denied: [ready, "denied:failed"], expired: [ready, "expired:failed", "replay:failed"],
          "wrong-digest": [ready, "wrong-digest:failed"], altered: [ready, "altered", failed], "wrong-signer": ["wrong-signer:unavailable"],
        };
        const expected = branches[run.scenario] ?? [ready, exchanged, "wrong-version", failed];
        const stages = events.map(e => e.status ? `${e.stage}:${e.status}` : e.stage);
        check(JSON.stringify(stages) === JSON.stringify(expected), "Wrong updater branch or answer");
        if (run.scenario === "expired") check(events[2].at - first.at >= 599000, "Premature expiry");
        record("updater-events", { attempt: first.attempt, stages, manifest: first.manifest, artifact: first.artifact, times: events.map(e => e.at) });
        return { attempt: first.attempt, terminal: events.at(-1).at, appliedAt: events[2]?.at };
      };
      let receipt;
      while (Date.now() < deadline) {
        await wait(500);
        guard();
        const evidence = join(work, "window.json");
        if (!existsSync(evidence)) continue;
        check(lstatSync(evidence).isFile() && realpathSync(evidence) === evidence && lstatSync(evidence).size <= 16384, "Invalid window receipt");
        const witness = JSON.parse(readFileSync(evidence, "utf8"));
        check(witness.feedManifest === run.feedManifest && witness.feedArtifact === run.feedArtifact, "Unexpected update feed");
        check(witness.nonce === nonce && witness.scenario === run.scenario && witness.outcome === run.outcome && Number.isSafeInteger(witness.at) && witness.at >= readyAt && witness.at <= Date.now(), "Window evidence missing");
        const { attempt, terminal, appliedAt } = verifyEvents(witness.at);
        const replay = run.scenario === "replay";
        await capture("window.png", witness.captureSha256, replay ? appliedAt : terminal, replay ? terminal : witness.at);
        const names = existsSync(folder) ? readdirSync(folder) : [];
        check(names.every(id => /^[a-f0-9-]{36}$/.test(id) && attemptId(id) === attempt && lstatSync(join(folder,id)).isDirectory()), "Unexpected work directory");
        if (!["applied", "rolled_back"].includes(run.outcome)) {
          if (run.outcome !== "quarantined") {
            check(identity(app) === original, "Unexpected installation replacement");
            await verify(app, 0);
          }
          const dirs = names.map(id => join(folder,id));
          if (run.outcome === "unchanged") check(run.scenario === "wrong-digest" ? dirs.length === 1 && readdirSync(dirs[0]).sort().join() === "staging-id,update.dmg" : dirs.length === 0, "Unexpected retained files");
          if (run.outcome === "occupied") check(dirs.length === 1 && readdirSync(dirs[0]).sort().join() === "previous-Enclavis Connect.app,staging-id" && readdirSync(join(dirs[0],"previous-Enclavis Connect.app")).length > 0 && identity(join(dirs[0],"previous-Enclavis Connect.app")) === witness.expectedSavedIdentity, "Unexpected overwrite");
          if (run.outcome === "exchange-refused") {
            check(dirs.length === 1 && readdirSync(dirs[0]).sort().join() === "connect.sqlite,staging-id", "Unexpected exchange");
            snapshot(join(dirs[0],"connect.sqlite"));
          }
          if (run.outcome === "quarantined") {
            const held = dirs.find(dir => existsSync(join(dir,"swap-pending")));
            check(held && databaseIdentity(join(held,"connect.sqlite")) !== database && !lstatSync(join(held,"refused.app"), { throwIfNoEntry: false }) && !lstatSync(join(held,"settled.json"), { throwIfNoEntry: false }), "Missing quarantine");
            const pending = readRecord(join(held,"swap-pending"));
            check(pending.previous === "previous-Enclavis Connect.app" && snapshot(join(held,"connect.sqlite")) === pending.database, "Wrong pending snapshot");
            const saved = join(held,"previous-Enclavis Connect.app");
            check(pending.original === original && pending.work === identity(held) && pending.database === identity(join(held,"connect.sqlite")) && pending.installedCode === run.codeHashes[0] && pending.updateCode === run.codeHashes[1] && identity(app) === witness.expectedInstalledIdentity && identity(saved) === witness.expectedSavedIdentity, "Unexpected recovery movement");
            if (run.scenario === "unrelated") check(identity(app) !== pending.incoming && identity(app) !== original && identity(saved) === original, "Unrelated installation moved");
            else {
              check(identity(app) === pending.incoming && (run.scenario === "substitute" ? identity(saved) !== original : identity(saved) === original), "Wrong quarantine identities");
              await verify(app, 1);
              if (run.scenario === "damaged") {
                let invalid = false;
                try { exec("/usr/bin/codesign", ["--verify", "--deep", "--strict", saved]); } catch (error) { invalid = error.status === 1; }
                check(invalid, "Expected a damaged sealed resource");
              } else await verify(saved, 0);
            }
          }
          receipt = { capture: witness.captureSha256, original, installed: identity(app), saved: witness.expectedSavedIdentity };
          break;
        }
        for (const id of names) {
          const held = join(folder,id), applied = run.outcome === "applied";
          const saved = join(held, applied ? "previous-Enclavis Connect.app" : "refused.app");
          const copy = join(held,"connect.sqlite");
          if (!existsSync(saved) || !existsSync(copy) || !existsSync(join(held,"settled.json")) || existsSync(join(held,"swap-pending"))) continue;
          check(readdirSync(held).sort().join() === [applied ? "previous-Enclavis Connect.app" : "refused.app", "connect.sqlite", "settled.json"].sort().join(), "Unexpected settled contents");
          check(identity(applied ? saved : app) === original && databaseIdentity(copy) !== database, "Backup or recovery mismatch");
          await verify(app, applied ? 1 : 0); await verify(saved, applied ? 0 : 1);
          const settled = readRecord(join(held,"settled.json"));
          check(settled.previous === "previous-Enclavis Connect.app" && snapshot(copy) === settled.database, "Wrong settled snapshot");
          check(!receipt && settled.work === identity(held) && settled.original === original && settled.incoming === identity(applied ? app : saved) && settled.database === identity(copy) && settled.installedCode === run.codeHashes[0] && settled.updateCode === run.codeHashes[1], "Inconsistent or multiple exchanges");
          if (run.scenario === "replay") {
            check(witness.firstInstalledIdentity === identity(app) && witness.firstSavedIdentity === identity(saved) && witness.replaySha256 !== witness.captureSha256, "Replay identities changed");
            await capture("replay.png", witness.replaySha256, terminal, witness.at);
          }
          receipt = { original, installed: identity(app), saved: identity(saved), databaseBytes: lstatSync(copy).size, capture: witness.captureSha256, replay: witness.replaySha256 };
        }
        break;
      }
      check(receipt, "No settled signed update observed"); record("observed-files", receipt);
      step = "live-service";
      const applied = run.outcome === "applied";
      if (run.scenario === "interrupted") {
        const pids = exec("/bin/ps", ["-ax", "-o", "pid="]).split(/\s+/);
        check(Number.isSafeInteger(before.processId) && pids.includes(String(process.pid)) && !pids.includes(String(before.processId)), "Cannot confirm original updater exited");
        check(await hash(join(runtime,run.before,"Enclavis Connect")) === run.outputs[0], "Original helper changed");
        const state = await health(liveSocket).catch(error => {
          if (error.code !== "ENOENT" || error.syscall !== "connect" || !absent(liveSocket)) throw error;
          // launchctl list reports an explicit dash in the PID column for a stopped job.
          const jobs = exec("/bin/launchctl", ["list"]).split("\n").map(line => line.trim().split(/\s+/)).filter(row => row.at(-1) === "com.enclavis.connect.connectd");
          check(jobs.length === 1 && jobs[0].length === 3 && jobs[0][0] === "-" && /^-?\d+$/.test(jobs[0][1]) && absent(liveSocket), "Cannot confirm service absence after interruption");
          record("confirmed-absence", { socket: "ENOENT", launchAgentPid: "-", lastExitStatus: Number(jobs[0][1]) });
        });
        // Crash-only launchd can restart the registered, previously installed helper.
        if (state !== undefined) {
          check(state?.schema === "ConnectHealthV1" && state.status === "running" && state.version === run.before && Number.isSafeInteger(state.processId) && state.processId > 0 && state.processId !== before.processId && typeof state.startedAt === "string" && state.startedAt.length > 0 && state.startedAt !== before.startedAt, "Unexpected activation after interruption");
          await checkService(state, 0);
        }
        check(databaseIdentity(db) === database, "Database replaced after interruption");
        guard(); record("interrupted", { database, answering: !!state, pid: state?.processId, version: state?.version }); record("completed", { scope: mode }); return;
      }
      if (applied) record("waiting-for-restart", { version: run.after });
      const after = await running(applied ? run.after : run.before);
      check(identity(db) === database && (applied ? before.startedAt !== after.startedAt && before.processId !== after.processId : before.startedAt === after.startedAt && before.processId === after.processId), "Unexpected daemon restart or data replacement");
      await checkService(after, applied ? 1 : 0);
      record(step, { version: after.version, pid: after.processId, database });
      if (applied) {
        let previous = after;
        const captures = new Set([receipt.capture, receipt.replay]);
        const steps = run.scenario === "settings-switch" ? ["window-relaunched", "settings-rollback", "settings-forward"] : ["window-relaunched"];
        for (step of steps) {
          const i = step === "settings-rollback" ? 0 : 1;
          const since = Date.now(), path = join(work, `${step}.json`);
          check(!existsSync(path), "Premature window witness");
          record(`waiting-for-${step}`, { version: versions[i], since });
          while (!existsSync(path)) { guard(); await wait(500); }
          guard();
          check(lstatSync(path).isFile() && realpathSync(path) === path && lstatSync(path).size <= 16384, "Invalid Settings witness");
          const witness = JSON.parse(readFileSync(path, "utf8"));
          check(witness.nonce === nonce && witness.version === versions[i] && Number.isSafeInteger(witness.at) && witness.at >= since && witness.at <= Date.now() && !captures.has(witness.captureSha256), "Stale Settings witness");
          await capture(`${step}.png`, witness.captureSha256, since, witness.at);
          captures.add(witness.captureSha256);
          const state = await running(versions[i]);
          await checkService(state, i);
          const pid = windowPid();
          check(pid !== firstWindow && !exec("/bin/ps", ["-ax", "-o", "pid="]).split(/\s+/).includes(String(firstWindow)), "Previous window still active");
          check(identity(app) === receipt.installed && identity(db) === database, "Unexpected app or database replacement");
          if (step === "window-relaunched") {
            check(state.processId === previous.processId && state.startedAt === previous.startedAt, "Service restarted twice");
          } else {
            const choice = readRecord(join(runtime,"chosen.json"));
            check(choice.version === versions[i] && choice.over === previous.version && state.processId !== previous.processId && state.startedAt !== previous.startedAt, "Settings switch failed to activate");
          }
          await verify(app, 1);
          record(step, { version: state.version, pid: state.processId, windowPid: pid, installed: identity(app), database, capture: witness.captureSha256 });
          previous = state;
        }
      }
    }
  }
  guard(); record("completed", { scope: mode });
}
main().catch(error => {
  if (report) record("failed", { step });
  console.error(step === "guard" ? error.message : `M9 stopped at ${step}; preserve evidence and discard the isolated VM.`);
  process.exitCode = 2;
});
