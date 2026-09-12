import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const root = resolve(process.argv[2] ?? new URL("..", import.meta.url).pathname);
const blocked = [/Clavis_Prod/, /private registry/, /BEGIN (RSA|EC|OPENSSH) PRIVATE KEY/, /sk-[A-Za-z0-9]{16,}/];
const privatePathPatterns = [
  /(?<![A-Za-z0-9._/-])\/Users\/[^\n"'`<>]*/g,
  /(?<![A-Za-z0-9._/-])\/home\/[^\n"'`<>]*/g,
  /(?<![A-Za-z0-9._/-])\/var\/folders\/[^\n"'`<>]*/g,
  /(?<![A-Za-z0-9._/-])\/private\/var\/folders\/[^\n"'`<>]*/g,
];
const filePrivatePathPatterns = [/file:\/\/(?:localhost)?\/(?:Users|home|var\/folders|private\/var\/folders)\/[^\n"'`<>]*/gi];
const httpUrlPattern = /https?:\/\/[^\s"'`<>]+/gi;
const historicalWriterPacketDigests = new Map([
  ["tasks/traces/20260901-100901-c1-c3-local-parity/p0-writer-packet.json", "077928221a038ce35305956f60e00d9689c7e9aba95f3e22ca6aef07c35aec79"],
  ["tasks/traces/20260901-100901-c1-c3-local-parity/p1-writer-packet.json", "e5c2e941cceaf8783940d78b8be4620bed20856803826404706389e03b32b1ee"],
]);
const permittedFixtureLocator = (relativePath, value) => relativePath === "tests/conformance/c2-packaged-upgrade-smoke.test.ts" && value === "/Users/tester";
const permittedOAuthFixture = (relativePath, literal) => new Set([
  "tests/conformance/agent-endpoint.test.ts\0access_token: \"codex-token\"",
  "tests/conformance/agent-endpoint-admission.test.ts\0access_token: \"fixture-access\"",
  "tests/conformance/oauth-http-exchange.test.ts\0access_token: \"codex-access\"",
  "tests/conformance/oauth-http-exchange.test.ts\0access_token: \"access\"",
]).has(`${relativePath}\0${literal}`);
const userPattern = process.env.USER ? new RegExp(process.env.USER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) : undefined;
const oauthFields = new Set(["access_token", "refresh_token"]);
const identifierStart = /[A-Za-z_$]/;
const identifierPart = /[A-Za-z0-9_$]/;

const stringValue = (raw) => {
  if (raw.startsWith("\"") && raw.endsWith("\"")) {
    try { return JSON.parse(raw); } catch { return raw.slice(1, -1); }
  }
  let value = raw.slice(1, -1);
  value = value.replace(/\\([\\'"`bnrtfv0])/g, (_match, escaped) => ({ b: "\b", n: "\n", r: "\r", t: "\t", f: "\f", v: "\v", "0": "\0" })[escaped] ?? escaped);
  return value;
};

const tokenize = (content) => {
  const tokens = [];
  let index = 0;
  let line = 1;
  const push = (kind, start, end, value) => tokens.push({ kind, start, end, value, line });
  while (index < content.length) {
    const character = content[index];
    if (/\s/.test(character)) { if (character === "\n") line += 1; index += 1; continue; }
    if (character === "/" && content[index + 1] === "/") {
      index += 2;
      while (index < content.length && content[index] !== "\n") index += 1;
      continue;
    }
    if (character === "/" && content[index + 1] === "*") {
      index += 2;
      while (index < content.length && !(content[index] === "*" && content[index + 1] === "/")) { if (content[index] === "\n") line += 1; index += 1; }
      index = Math.min(content.length, index + 2);
      continue;
    }
    if (character === "\"" || character === "'" || character === "`") {
      const start = index;
      const quote = character;
      index += 1;
      let interpolation = false;
      while (index < content.length) {
        if (content[index] === "\\") { index += 2; continue; }
        if (quote === "`" && content[index] === "$" && content[index + 1] === "{") interpolation = true;
        if (content[index] === quote) { index += 1; break; }
        if (content[index] === "\n") line += 1;
        index += 1;
      }
      const raw = content.slice(start, index);
      push("string", start, index, interpolation ? undefined : stringValue(raw));
      continue;
    }
    if (identifierStart.test(character)) {
      const start = index;
      index += 1;
      while (index < content.length && identifierPart.test(content[index])) index += 1;
      push("identifier", start, index, content.slice(start, index));
      continue;
    }
    if (/\d/.test(character)) {
      const start = index;
      index += 1;
      while (index < content.length && /[\w.]/.test(content[index])) index += 1;
      push("number", start, index, content.slice(start, index));
      continue;
    }
    const start = index;
    const compound = ["=>", "===", "!==", "==", "!=", "&&", "||", "??", "?.", "+=", "-=", "**"].find((value) => content.startsWith(value, index));
    index += compound?.length ?? 1;
    push("punct", start, index, compound ?? character);
  }
  return tokens;
};

const matchingPairs = (tokens) => {
  const pairs = new Map();
  const stack = [];
  const opening = new Set(["(", "[", "{"]);
  const closing = new Map([["}", "{"], ["]", "["], [")", "("]]);
  for (let index = 0; index < tokens.length; index += 1) {
    const value = tokens[index].value;
    if (opening.has(value)) stack.push([value, index]);
    else if (closing.has(value)) {
      const expected = closing.get(value);
      const entry = stack.at(-1);
      if (entry?.[0] === expected) { stack.pop(); pairs.set(entry[1], index); pairs.set(index, entry[1]); }
    }
  }
  return pairs;
};

const buildScopes = (tokens) => {
  const rootScope = { parent: undefined, bindings: new Map(), start: 0, end: tokens.length };
  const scopeAt = [];
  const openScopes = new Map();
  const stack = [rootScope];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    scopeAt[index] = stack.at(-1);
    if (token.value === "{") {
      const child = { parent: stack.at(-1), bindings: new Map(), start: index + 1, end: tokens.length };
      openScopes.set(index, child);
      stack.push(child);
    } else if (token.value === "}") {
      const child = stack.pop();
      if (child !== undefined) child.end = index;
      scopeAt[index] = child ?? rootScope;
    }
  }
  return { rootScope, scopeAt, openScopes };
};

const resolveBinding = (scope, name) => {
  for (let current = scope; current !== undefined; current = current.parent) {
    const binding = current.bindings.get(name);
    if (binding !== undefined) return binding;
  }
  return undefined;
};

const staticOAuthExpression = (tokens, start, pairs) => {
  const parse = (index) => {
    const token = tokens[index];
    let atom;
    if (token?.kind === "string") atom = { end: index + 1, value: token.value };
    if (token?.value === "(") {
      const close = pairs.get(index);
      const inner = parse(index + 1);
      if (close === undefined || inner === undefined || inner.end !== close) return undefined;
      atom = { end: close + 1, value: inner.value };
    }
    if (token?.value === "[") {
      const close = pairs.get(index);
      if (close === undefined
        || tokens[index + 1]?.kind !== "string"
        || tokens[index + 2]?.value !== ","
        || tokens[index + 3]?.kind !== "string"
        || tokens[index + 4]?.value !== "]"
        || tokens[index + 5]?.value !== "."
        || tokens[index + 6]?.value !== "join"
        || tokens[index + 7]?.value !== "("
        || tokens[index + 8]?.kind !== "string"
        || tokens[index + 8].value !== ''
        || tokens[index + 9]?.value !== ")"
        || close !== index + 4) return undefined;
      atom = { end: index + 10, value: `${tokens[index + 1].value}${tokens[index + 3].value}` };
    }
    if (atom === undefined) return undefined;
    if (tokens[atom.end]?.value !== '+') return atom;
    const second = parse(atom.end + 1);
    return second === undefined ? atom : { end: second.end, value: `${atom.value}${second.value}` };
  };
  const first = parse(start);
  if (first === undefined) return undefined;
  return oauthFields.has(first.value) ? { end: first.end, oauth: true } : undefined;
};

const collectBindings = (tokens, scopeAt, openScopes, pairs) => {
  const declarations = new Set();
  const expressionArrowShadows = [];
  const declare = (scope, name, oauth, index) => {
    if (scope === undefined || typeof name !== "string") return;
    scope.bindings.set(name, { name, oauth, index });
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (["const", "let", "var"].includes(token.value) && tokens[index + 1]?.kind === "identifier") {
      const name = tokens[index + 1].value;
      declarations.add(index + 1);
      const expression = tokens[index + 2]?.value === "=" ? staticOAuthExpression(tokens, index + 3, pairs) : undefined;
      declare(scopeAt[index], name, expression?.oauth === true, index + 1);
    }
    if (token.value === "function" && tokens[index + 1]?.kind === "identifier") {
      declarations.add(index + 1);
      declare(scopeAt[index], tokens[index + 1].value, false, index + 1);
      const open = tokens.slice(index + 2).findIndex((candidate) => candidate.value === "(");
      const openIndex = open < 0 ? -1 : index + 2 + open;
      const closeIndex = openIndex < 0 ? undefined : pairs.get(openIndex);
      const bodyIndex = closeIndex === undefined ? undefined : closeIndex + 1;
      const bodyScope = bodyIndex === undefined ? undefined : openScopes.get(bodyIndex);
      if (bodyScope !== undefined) for (let parameter = openIndex + 1; parameter < closeIndex; parameter += 1) if (tokens[parameter].kind === "identifier") declare(bodyScope, tokens[parameter].value, false, parameter);
    }
    if (token.value === "catch" && tokens[index + 1]?.value === "(") {
      const closeIndex = pairs.get(index + 1);
      const bodyScope = closeIndex === undefined ? undefined : openScopes.get(closeIndex + 1);
      if (bodyScope !== undefined) for (let parameter = index + 2; parameter < closeIndex; parameter += 1) if (tokens[parameter].kind === "identifier") declare(bodyScope, tokens[parameter].value, false, parameter);
    }
    if (token.value === "=>") {
      const bodyIndex = index + 1;
      const bodyScope = tokens[bodyIndex]?.value === "{" ? openScopes.get(bodyIndex) : undefined;
      const parameterNames = [];
      if (tokens[index - 1]?.value === ")") {
        const openIndex = pairs.get(index - 1);
        if (openIndex !== undefined) for (let parameter = openIndex + 1; parameter < index - 1; parameter += 1) if (tokens[parameter].kind === "identifier") parameterNames.push(tokens[parameter].value);
      } else if (tokens[index - 1]?.kind === "identifier") parameterNames.push(tokens[index - 1].value);
      if (bodyScope !== undefined) {
        for (const name of parameterNames) declare(bodyScope, name, false, index - 1);
      } else if (parameterNames.length > 0) {
        let end = bodyIndex;
        const bodyClose = pairs.get(bodyIndex);
        if (bodyClose !== undefined) end = bodyClose + 1;
        else {
          while (end < tokens.length && ![",", ";"].includes(tokens[end]?.value)) end += 1;
        }
        expressionArrowShadows.push({ start: bodyIndex, end, names: new Set(parameterNames) });
      }
    }
  }
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.kind !== "identifier" || tokens[index + 1]?.value !== "=" || declarations.has(index)) continue;
    const binding = resolveBinding(scopeAt[index], token.value);
    if (binding !== undefined) binding.oauth = false;
  }
  return { declarations, expressionArrowShadows };
};

const maskHttpUrls = (content) => {
  const masked = [...content];
  for (const match of content.matchAll(httpUrlPattern)) for (let index = match.index ?? 0; index < (match.index ?? 0) + match[0].length; index += 1) masked[index] = " ";
  return masked.join("");
};

const scanOAuthAssignments = (content) => {
  const tokens = tokenize(content);
  const pairs = matchingPairs(tokens);
  const { scopeAt, openScopes } = buildScopes(tokens);
  const { expressionArrowShadows } = collectBindings(tokens, scopeAt, openScopes, pairs);
  const arrowParameterShadows = (index, name) => expressionArrowShadows.some((shadow) => index >= shadow.start && index < shadow.end && shadow.names.has(name));
  const findings = [];
  const seen = new Set();
  const add = (start, end, rhs) => {
    if (rhs === undefined || rhs.length === 0) return;
    const key = `${start}:${end}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push(content.slice(tokens[start].start, tokens[end - 1].end));
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const key = tokens[index];
    const next = tokens[index + 1];
    const rhs = tokens[index + 2];
    if ((key.kind === "identifier" || key.kind === "string") && oauthFields.has(key.value) && (next?.value === ":" || next?.value === "=") && rhs?.kind === "string") add(index, index + 3, rhs.value);
    if (key.value !== "[") continue;
    const close = pairs.get(index);
    if (close === undefined) continue;
    const inside = tokens[index + 1];
    const operator = tokens[close + 1];
    const value = tokens[close + 2];
    if ((operator?.value !== ":" && operator?.value !== "=") || value?.kind !== "string") continue;
    const direct = inside?.kind === "string" && oauthFields.has(inside.value);
    const expression = staticOAuthExpression(tokens, index + 1, pairs);
    const computed = inside?.kind === "identifier"
      && !arrowParameterShadows(index, inside.value)
      && resolveBinding(scopeAt[index], inside.value)?.oauth === true;
    if (!(direct || computed || expression?.end === close || (expression?.oauth === true && expression.end === close))) continue;
    let start = index;
    if (operator.value === "=") {
      let cursor = index - 1;
      while (tokens[cursor - 1]?.value === "." && tokens[cursor]?.kind === "identifier") cursor -= 2;
      if (tokens[cursor]?.kind === "identifier") start = cursor;
    }
    add(start, close + 3, value.value);
  }
  for (let index = 0; index + 3 < tokens.length; index += 1) {
    if (tokens[index].value !== "." || tokens[index + 1]?.kind !== "identifier" || !oauthFields.has(tokens[index + 1].value) || tokens[index + 2]?.value !== "=" || tokens[index + 3]?.kind !== "string") continue;
    add(index, index + 4, tokens[index + 3].value);
  }
  return findings;
};

const historicalPrivatePathScan = (relativePath, content) => {
  const expectedDigest = historicalWriterPacketDigests.get(relativePath);
  if (expectedDigest === undefined || createHash("sha256").update(content).digest("hex") !== expectedDigest) return content;
  try {
    const packet = JSON.parse(content);
    const worktree = packet?.lane?.worktree;
    if (typeof worktree !== "string" || !/^(?:\/Users|\/home|\/var\/folders|\/private\/var\/folders)\/.+$/.test(worktree) || !Array.isArray(packet?.task?.read)) return content;
    const redacted = { ...packet, lane: { ...packet.lane, worktree: "<historical-locator>" }, task: { ...packet.task, read: packet.task.read.map((entry) => typeof entry === "string" && /^(?:\/Users|\/home|\/var\/folders|\/private\/var\/folders)\/.+$/.test(entry) ? "<historical-locator>" : entry) } };
    return JSON.stringify(redacted);
  } catch { return content; }
};

const files = execFileSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean).filter((path) => /\.(ts|js|json|rs|toml|html|css|yml|yaml|mjs)$/.test(path)).map((path) => join(root, path));
const failures = [];
for (const path of files) {
  const content = readFileSync(path, "utf8");
  const relativePath = relative(root, path);
  if (relativePath === "scripts/source-scan.mjs" || relativePath === "tests/conformance/guards.test.ts") continue;
  const patterns = relativePath.startsWith("docs/live-proof/") && userPattern ? [...blocked, userPattern] : blocked;
  for (const pattern of patterns) { const match = content.match(pattern); if (match) failures.push(`${relativePath}: ${match[0]}`); }
  const privatePathContent = historicalPrivatePathScan(relativePath, content);
  const withoutPublicHttpUrls = maskHttpUrls(privatePathContent);
  for (const pattern of privatePathPatterns) for (const match of withoutPublicHttpUrls.matchAll(pattern)) if (!permittedFixtureLocator(relativePath, match[0])) failures.push(`${relativePath}: ${match[0]}`);
  for (const pattern of filePrivatePathPatterns) for (const match of privatePathContent.matchAll(pattern)) if (!permittedFixtureLocator(relativePath, match[0])) failures.push(`${relativePath}: ${match[0]}`);
  for (const literal of scanOAuthAssignments(content)) if (!permittedOAuthFixture(relativePath, literal)) failures.push(`${relativePath}: ${literal}`);
}
if (failures.length) { console.error(failures.join("\n")); process.exit(1); }
console.log(`source scan clean: ${files.length} files`);
