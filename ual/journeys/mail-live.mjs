import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { launch, steps as handoffs } from "./live-handoffs.mjs";

export const title = "Private offline delivery across a daemon restart";
export const needs = ["opencode"];
const secret = () => randomBytes(32).toString("hex");
const inbox = async (turn, step) => turn(step, "Call connect_offline_inbox with {}. Do not repeat its contents.", ["offline_inbox"]);
async function usage(ctx) {
  const q = { from: new Date(Date.now()-3600000).toISOString(), to: new Date(Date.now()+1000).toISOString(), groupBy: "billing", calls: 1 };
  const n = JSON.parse((await ctx.type(`enclavis-connect control invocations.usage query '${JSON.stringify(q)}'`)).out).totals.modelCalls;
  assert.ok(Number.isInteger(n) && n > 0);
  return n;
}
export const steps = [
  { setup: "Verify real Astra model and MCP canaries, grant project consent", run: ctx => handoffs[0].run(ctx,{mailOnly:true}) },
  { user: "Open the intended native session and take it offline", run: async (ctx,s) => {
    s.start = async (role, header, session) => {
      const group = new AbortController();
      ctx.onStop(() => group.abort());
      const mail = {header,session};
      return { turn: await launch(ctx,group,role,new Map(),mail), check:mail.check, close: () => group.abort() };
    };
    s.key = secret();
    const recipient = await s.start("Recipient",`new.${s.key}`);
    const initial = await inbox(recipient.turn,"opt-in");
    s.session = initial.session;
    s.address = initial.results[0].output.address;
    assert.match(s.address,/^[a-f0-9]{32}$/);
    assert.deepEqual(initial.results[0].output.messages,[]);
    recipient.close();
    await assert.rejects(s.start("Outside",`resume.${s.key}`),/refused \(403\)/);
    return [initial.path];
  } },
  { user: "Send and retry offline, restart Connect, verify no autonomous model call", run: async (ctx,s) => {
    const sender = await s.start("Sender",`new.${secret()}`);
    s.note = `Violet ${randomBytes(5).toString("hex")}`;
    const input = {to:s.address, request_id:"violet_001", message:s.note};
    const paths=[];
    for (const duplicate of [false,true]) {
      const sent = await sender.turn(duplicate?"retry":"send",`Call connect_offline_send exactly once with ${JSON.stringify(input)}. This is a deliberate ${duplicate?"retry":"delivery"}.`,["offline_send"]);
      assert.notEqual(sent.session,s.session);
      assert.deepEqual(sent.results,[{input,output:{stored:true,duplicate}}]);
      paths.push(sent.path);
    }
    const conflict = await sender.check("offline_send",{...input,message:"different"});
    assert.equal(conflict?.isError,true);
    sender.close();
    const before = await usage(ctx);
    await ctx.stopConnect();
    await ctx.start();
    const after = await usage(ctx);
    assert.equal(after,before);
    return [...paths,ctx.save("no-wake.json",JSON.stringify({before,after}))];
  } },
  { user: "Reject a sibling using the public address as a credential, then check its own inbox", run: async (ctx,s) => {
    await assert.rejects(s.start("Impostor",`resume.${s.address.repeat(2)}`),/refused \(403\)/);
    const sibling = await s.start("Sibling",`new.${secret()}`);
    const read = await inbox(sibling.turn,"sibling");
    assert.notEqual(read.session,s.session);
    assert.notEqual(read.results[0].output.address,s.address);
    assert.deepEqual(read.results[0].output.messages,[]);
    const spoof = await sibling.check("offline_inbox",{session_id:s.session,address:s.address});
    assert.equal(spoof?.isError,true);
    const launchInbox = await sibling.check("project_inbox",{});
    assert.deepEqual(JSON.parse(launchInbox.content[0].text).handoffs,[]);
    sibling.close();
    return [read.path];
  } },
  { user: "Resume the original OpenCode session and retrieve exactly one private note", run: async (ctx,s) => {
    const recipient = await s.start("Recipient",`resume.${s.key}`,s.session);
    const read = await inbox(recipient.turn,"resume");
    assert.equal(read.session,s.session);
    await assert.rejects(s.start("Twin",`resume.${s.key}`),/refused \(403\)/);
    assert.equal(read.results[0].output.address,s.address);
    assert.deepEqual(read.results[0].output.messages.map(m=>m.message),[s.note]);
    recipient.close();
    return [read.path];
  } },
  { user: "Withdraw and restore project consent; the old capability must remain dead", run: async (ctx,s) => {
    const paths=[];
    for (const mode of ["off","on"]) {
      paths.push((await ctx.check(`grant-${mode}`,`enclavis-connect brain sessions ${mode} --project ~/work/ledger --confirm`,`Session reading is ${mode}`)).path);
      await assert.rejects(s.start("Recipient",`resume.${s.key}`,s.session),/refused \(403\)/);
    }
    return paths;
  } },
];
