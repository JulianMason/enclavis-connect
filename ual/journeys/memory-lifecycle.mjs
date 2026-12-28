import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrateOwnerDatabase } from '../../packages/connect/dist/internal/persistence/migrations.js';
import { handleMemory } from '../../packages/connect/dist/internal/control/memory-commands.js';
import { noteHash, observeTurns, reflect } from '../../packages/connect/dist/internal/agents/memory-runner.js';

export const title = 'Brain forgets scoped evidence and only retires confirmed notes';
export const steps = [{
  user: 'Forget one project fact, then supply new and conflicting evidence.',
  see: 'Only eligible evidence reaches the observer. Unconfirmed changes leave the originals intact.',
  async run() {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('PRAGMA foreign_keys = ON');
      migrateOwnerDatabase(db, 1);
      const at = '2026-11-04T09:00:00.000Z';
      const now = new Date('2026-11-05T10:00:00.000Z');
      const add = (text, project = 'p', priority = 'high', history = [{agent:'atlas',at}]) =>
        db.prepare(`INSERT INTO memory_items(text,priority,project,happened_at,learned_at,agent_ids_json,sources_json,origin,state,text_hash,topic) VALUES(?,?,?, ?,?,'["atlas"]',?,'observer','active',?,'Release')`)
          .run(text, priority, project, at, at, JSON.stringify(history), noteHash(text)).lastInsertRowid;
      const active = () => db.prepare("SELECT * FROM memory_items WHERE state='active' ORDER BY id").all();
      const forget = itemId => handleMemory('/memory/change', JSON.stringify({op:'forget',itemId}), db, {});
      const fact = 'Copy production logs to staging.';
      const reverse = 'Copy staging logs to production.';
      const id = add(fact);
      add(reverse); add('Copy production logs to test.'); add(fact,'q');
      add('Old alias','p','high',[{agent:'atlas',at,hash:noteHash(fact)}]);
      const queue = db.prepare('INSERT INTO memory_turns(session_hash,agent_id,project,at,user_text,assistant_text,tokens) VALUES(?,?,?, ?,?,?,10)');
      for (const project of ['p','q']) queue.run('a'.repeat(64),'atlas',project,at,'Recall',fact);
      assert.equal(JSON.parse((await forget(id)).body).forgotten,2);
      assert.deepEqual(active().map(r => r.text),[reverse,'Copy production logs to test.',fact]);
      assert.deepEqual(db.prepare('SELECT project FROM memory_turns').all().map(r => r.project),['q']);
      const turn = (user, assistant = '', agentId = 'atlas') => ({at:'2026-11-05T09:00:01.000Z',user,assistant,agentId});
      const answer = line => `<observations>\n${line}\n</observations>`;
      const bullet = (priority,text) => `* ${priority} (2026-11-05 09:00) [project] {Release} ${text}`;
      let done = 0;
      const observe = (turns, line, inspect = () => {}) => observeTurns(db,async (_,__,prompt) => {
        inspect(prompt); return answer(line);
      },'stub',now,turns,'p',() => done++,() => true);
      await observe([turn(fact),turn('Recall',`Here:\n${fact}`),turn(`Please remember ${fact} Thanks.`)],'',assert.fail);
      assert.equal(done,1);
      await observe([turn(fact),turn('We ship Fridays.'),turn('Other topic','','other')],
        [bullet('high','We ship Fridays.'),bullet('high','Unsupported guess.')].join('\n'), prompt => {
          assert(!prompt.includes(fact)); assert(prompt.includes('We ship Fridays.'));
        });
      assert.equal(active().length,4);
      assert.deepEqual(JSON.parse(active().at(-1).agent_ids_json),['atlas']);
      const policy = add('We use npm.');
      const blocker = add('Windows builds blocked pending approval.','p','low');
      const update = (id,priority,text,user = text) => observe([turn(user)],bullet(priority,`${text} <- #${id}`));
      await update(policy,'high','pnpm replaces npm.','Maybe pnpm replaces npm.');
      await update(blocker,'low','Windows tests passed.');
      assert(active().some(r => r.id === policy) && active().some(r => r.id === blocker));
      await update(policy,'high','pnpm replaces npm.');
      await update(blocker,'low','Windows builds are unblocked.');
      assert(!active().some(r => r.id === policy || r.id === blocker));
      assert.equal(JSON.parse(active().at(-1).sources_json).length,2);
      const keep = add('Ship only on Friday.','p','medium');
      const other = add('Never ship on Friday.','p','medium');
      const items = db.prepare('SELECT id,text,text_hash,priority,project,happened_at,agent_ids_json,sources_json,topic FROM memory_items WHERE priority=\'medium\'').all();
      const merge = () => reflect(db,async () => answer(`* medium (2026-11-04 09:00) [project] {Release} Ship only on Friday. <- #${keep} #${other}`),'stub',{project:'p',items});
      await assert.rejects(merge,/could not read/);
      assert(active().some(r => r.id === other));
      const bad = add('We use yarn.','p','high',[{agent:'other',at}]);
      await assert.rejects(update(bad,'high','pnpm replaces yarn.'),/could not read/);
      assert(active().some(r => r.id === bad));
      const preference = add('I prefer short summaries.');
      db.prepare("UPDATE memory_items SET topic='Preference: Length' WHERE id=?").run(preference);
      const unrelated = 'I prefer short names.';
      await observe([turn(unrelated)],bullet('high',`${unrelated} <- #${preference}`).replace('{Release}','{Preference: Length}'));
      assert(active().some(r => r.id === preference));
      const replacement = 'I prefer long summaries. This replaces my standing summary preference.';
      const change = `I no longer prefer short summaries. ${replacement}`;
      const correction = bullet('high',`${replacement} <- #${preference}`).replace('{Release}','{Preference: Length}');
      await observe([turn(change.replace('short','brief'))],correction);
      await observe([turn(change),turn(change)],correction);
      await observe([turn(change)],`${correction}\n${correction}`);
      assert(active().some(r => r.id === preference));
      const route = add('Packages must leave via the rear exit.');
      const rule = 'Packages must now leave via the front exit instead of the rear exit.';
      const delay = add('The audit is blocked until the report arrives.','p','low');
      const cleared = 'The report arrived and the audit is finished. There is no remaining blocker.';
      const stored = add('Backup tools usually stay beside the workbench.');
      const restated = 'We usually put spare equipment alongside the workbenches.';
      queue.run('b'.repeat(64),'atlas','p',at,'Recall',restated);
      assert.equal(JSON.parse((await forget(stored)).body).forgotten,1);
      assert.equal(db.prepare("SELECT count(*) n FROM memory_turns WHERE project='p'").get().n,0);
      const erased = db.prepare('SELECT text,topic,sources_json FROM memory_items WHERE id=?').get(stored);
      assert.equal(erased.text + erased.topic,'');
      assert.doesNotMatch(erased.sources_json,/tools|workbench/i);
      await observe([turn(restated),turn('Recall',restated)],'',assert.fail);
      await update(route,'high',rule,`Proposal: ${rule}`);
      await update(delay,'low',cleared.replace('report','invoice'));
      await update(delay,'low',cleared.replace('audit','review'));
      await observe([turn('Any news?',cleared)],bullet('low',`${cleared} <- #${delay}`));
      assert(active().some(r => r.id === route) && active().some(r => r.id === delay));
      await observe([turn(change),turn(`Policy change: ${rule}`),turn(cleared),turn(restated)],
        [correction,bullet('high',`${rule} <- #${route}`),bullet('low',`${cleared} <- #${delay}`)].join('\n'),
        prompt => assert.doesNotMatch(prompt,/workbench/i));
      assert(!active().some(r => [preference,route,delay].includes(r.id) || r.text === cleared));
      for (const text of [replacement,rule]) assert.equal(JSON.parse(active().find(r => r.text === text).sources_json).length,2);
      const broken = add('Broken history','p','high',{bad:true});
      assert.equal((await forget(broken)).status,200);
      return 'Synthetic queue, observer, corrections, blocker resolution, reflection and forget checked in SQLite memory.';
    } finally { db.close(); }
  },
}];
