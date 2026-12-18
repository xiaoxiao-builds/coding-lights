import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  createGrokMoltenQuotaObserver,
  readGrokBuildConversationPresentations as read,
  readGrokBuildConversationViewStates as readViews,
} from "@coding-lights/grok-build/conversation-metadata";
import { sqliteFamilyIsBounded } from "../src/shared/sqlite-snapshot.mjs";
const A = "00000006-0000-4000-8000-000000000006";
const B = "00000009-0000-4000-8000-000000000009";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-display-fixture-"));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const databasePath = path.join(root, "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb");
  fs.mkdirSync(path.dirname(databasePath), {recursive:true});
  fs.writeFileSync(databasePath, "fixture-only");
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE composerHeaders (composerId TEXT PRIMARY KEY, value TEXT)");
  t.after(() => db.close());
  const put = (id, data) => db.prepare("INSERT OR REPLACE INTO composerHeaders VALUES (?,?)").run(id, JSON.stringify({composerId: id, ...data}));
  const options = {enabled: true, homeDir:root, inspectDatabase: (_path, inspect) => inspect(db), isDatabaseBounded: sqliteFamilyIsBounded};
  return {db, put, options, databasePath};
}
test("default off and empty/invalid IDs perform zero stat or snapshot reads", t => {
  t.mock.method(fs, "lstatSync", () => assert.fail("unexpected source stat"));
  const inspectDatabase = () => assert.fail("unexpected database read");
  assert.equal(read([A], {inspectDatabase, isDatabaseBounded: sqliteFamilyIsBounded}).size, 0);
  for (const ids of [[], ["../private"], Array.from({length:33}, (_,i) => `${i}`)]) assert.equal(read(ids,{enabled:true,inspectDatabase,isDatabaseBounded:sqliteFamilyIsBounded}).size,0);
});
test("original names and exact side-chat parent only; private fields never selected", t => {
  const {db, put, options} = fixture(t);
  put(A, {name:"Main", prompt:"PRIVATE_BODY_SENTINEL", token:"PRIVATE_TOKEN"});
  put(B, {name:"Branch", subagentInfo:{parentComposerId:A,subagentTypeName:"side-chat",forkedFromComposerId:B}});
  const calls = [];
  const prepare = db.prepare.bind(db);
  options.inspectDatabase = (_path, inspect) => inspect({prepare(sql) {calls.push(sql); return prepare(sql);}});
  assert.deepEqual(read([B], options).get(B), {id:B,title:"Branch",parent_id:A,parent_title:"Main",relation:"side_session"});
  assert.equal(calls.length,2);
  assert.equal(calls[0], "PRAGMA table_info(composerHeaders)");
  assert.doesNotMatch(calls.join("\n"), /SELECT\s+value|ItemTable|composerData|bubble|token|prompt/iu);
});
test("internal subagents and arbitrary fork pointers never fabricate user lineage", t => {
  const {put, options} = fixture(t);
  put(A, {name:"Main"});
  for (const kind of ["generalPurpose", "shell", null, ["side-chat"], {}]) {
    put(B,{name:"Child",subagentInfo:{parentComposerId:A,subagentTypeName:kind,forkedFromComposerId:A}});
    assert.deepEqual(read([B],options).get(B),{id:B,title:"Child"});
  }
});
test("missing parent preserves name; identity mismatch, corruption and oversized rows degrade", t => {
  const {db,put,options} = fixture(t);
  put(B,{name:"Branch",subagentInfo:{parentComposerId:A,subagentTypeName:"side-chat"}});
  assert.deepEqual(read([B],options).get(B),{id:B,title:"Branch"});
  put(B,{composerId:A,name:"Wrong"}); assert.equal(read([B],options).get(B),null);
  put(B,{name:"Large",ignored:"x".repeat(256*1024)}); assert.equal(read([B],options).get(B),null);
  db.prepare("UPDATE composerHeaders SET value = ? WHERE composerId = ?").run("{bad",B);
  assert.equal(read([B],options).get(B),null);
});
test("titles are escaped by consumers, UTF-16 bounded and invalid controls rejected", t => {
  const {put,options}=fixture(t);
  put(B,{name:"😀".repeat(100)}); assert.equal(read([B],options).get(B).title,"😀".repeat(64));
  put(B,{name:"Bad\nTitle"}); assert.equal(read([B],options).get(B),null);
});
test("snapshot failures return revocation only and do not expose source errors", t => {
  const {options}=fixture(t);
  let called=false;
  assert.deepEqual(read([A],{...options,inspectDatabase(){called=true;throw Error("PRIVATE_SENTINEL");}}),new Map([[A,null]]));
  assert.equal(called,true);
});

test("duplicate selected metadata is rejected rather than trusting SQL first value", t => {
  const {db,options}=fixture(t);
  for (const value of [
    `{"composerId":"${B}","name":"First","name":"Second"}`,
    `{"composerId":"${B}","name":"Branch","subagentInfo":{"parentComposerId":"${A}","parentComposerId":"${B}","subagentTypeName":"side-chat"}}`,
  ]) {
    db.prepare("INSERT OR REPLACE INTO composerHeaders VALUES (?,?)").run(B,value);
    assert.equal(read([B],options).get(B),null);
  }
});

test("source family total bytes are capped before snapshot allocation", t => {
  const {options,databasePath}=fixture(t);
  options.inspectDatabase=()=>assert.fail("oversized family must not allocate snapshot");
  fs.truncateSync(databasePath,8*1024*1024*1024);
  fs.writeFileSync(databasePath+"-wal","");
  fs.truncateSync(databasePath+"-wal",8*1024*1024*1024+1);
  assert.deepEqual(read([A],options),new Map([[A,null]]));
});
test("large source below clone cap still inspects only exact bounded metadata", t => {
  const {options,databasePath,put}=fixture(t);
  // Sparse fixture reserves size metadata only; no large bytes are read/copied.
  fs.truncateSync(databasePath,1024*1024*1024);
  put(A,{name:"Existing conversation"});
  let snapshots=0;
  const inspect=options.inspectDatabase;
  options.inspectDatabase=(target, callback)=>{snapshots++;return inspect(target,callback);};
  assert.deepEqual(read([A],options),new Map([[A,{id:A,title:"Existing conversation"}]]));
  assert.equal(snapshots,1);
});
test("all family members must be owned ordinary single-link files", t => {
  const {options,databasePath}=fixture(t);
  options.inspectDatabase=()=>assert.fail("unsafe family must not allocate snapshot");
  const original=databasePath+".original";
  fs.renameSync(databasePath,original);
  fs.symlinkSync(original,databasePath);
  assert.deepEqual(read([A],options),new Map([[A,null]]));
  fs.unlinkSync(databasePath);fs.renameSync(original,databasePath);
  fs.linkSync(databasePath,databasePath+"-wal");
  assert.deepEqual(read([A],options),new Map([[A,null]]));
  fs.unlinkSync(databasePath+"-wal");
  fs.mkdirSync(databasePath+"-shm");
  assert.deepEqual(read([A],options),new Map([[A,null]]));
});
test("wrong owner is rejected before snapshot", t => {
  const {options,databasePath}=fixture(t);
  options.inspectDatabase=()=>assert.fail("wrong owner must not allocate snapshot");
  const original=fs.lstatSync;
  t.mock.method(fs,"lstatSync",(target,...args)=>{
    const st=original(target,...args);
    return target===databasePath?new Proxy(st,{get(value,key){return key==="uid"?process.getuid()+1:Reflect.get(value,key);}}):st;
  });
  assert.deepEqual(read([A],options),new Map([[A,null]]));
});
test("schema without exact primary key and value never prepares metadata SELECT", t => {
  for (const schema of [
    "CREATE TABLE composerHeaders (composerId TEXT, value TEXT)",
    "CREATE TABLE composerHeaders (composerId TEXT PRIMARY KEY, other TEXT)",
    "CREATE VIEW composerHeaders AS SELECT 'fixture' AS composerId, '{}' AS value",
    "CREATE TABLE composerHeaders (composerId TEXT, other TEXT, value TEXT, PRIMARY KEY(composerId,other))",
  ]) {
    const {db,options}=fixture(t);
    db.exec("DROP TABLE composerHeaders");
    db.exec(schema);
    const calls=[];
    const prepare=db.prepare.bind(db);
    options.inspectDatabase=(_path,inspect)=>inspect({prepare(sql){
      calls.push(sql);
      assert.equal(sql,"PRAGMA table_info(composerHeaders)","metadata SELECT must not be prepared");
      return prepare(sql);
    }});
    assert.deepEqual(read([A],options),new Map([[A,null]]));
    assert.deepEqual(calls,["PRAGMA table_info(composerHeaders)"]);
  }
});

test("view reader selects only exact Cursor headers and the fixed selectedAgent key", t => {
  const { db, options, put } = fixture(t);
  db.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB)");
  const putSelection = db.prepare("INSERT OR REPLACE INTO ItemTable VALUES (?, ?)");
  put(A, { hasUnreadMessages: true, lastUpdatedAt: 1_795_000_000_123, name: "Synthetic name" });
  put(B, { hasUnreadMessages: 0, lastUpdatedAt: null, isArchived: true });
  putSelection.run("unrelated.key", B);
  const sql = [];
  options.inspectDatabase = (_filename, inspect) => inspect({
    prepare(query) { sql.push(query); return db.prepare(query); },
  });
  for (const value of [A, JSON.stringify(A), Buffer.from(A)]) {
    putSelection.run("cursor/glass.selectedAgent", value);
    assert.deepEqual(readViews([A, B, A], options), {
      selectedAgentId: A,
      states: new Map([
        [A, { hasUnreadMessages: 1, lastUpdatedAtMs: 1_795_000_000_123, isArchived: null }],
        [B, { hasUnreadMessages: 0, lastUpdatedAtMs: null, isArchived: 1 }],
      ]),
    });
  }
  putSelection.run("cursor/glass.selectedAgent", JSON.stringify({ id: A }));
  assert.equal(readViews([A], options).selectedAgentId, null);
  assert.doesNotMatch(sql.join("\n"), /name|title|prompt|transcript|summary/i);
  assert.match(sql.join("\n"), /headers\.composerId = \?/);
});

test("view reader rejects duplicate, malformed and oversized headers; invalid numbers cannot prove a read", t => {
  const { db, options } = fixture(t);
  const putRaw = db.prepare("INSERT OR REPLACE INTO composerHeaders VALUES (?, ?)");
  for (const raw of [
    '{"hasUnreadMessages":1,"hasUnreadMessages":0,"lastUpdatedAt":1}',
    '{"hasUnreadMessages":0,"lastUpdatedAt":1,"lastUpdatedAt":2}',
    '{"hasUnreadMessages":0,',
    JSON.stringify({ hasUnreadMessages: false, ignored: "x".repeat(65536) }),
  ]) {
    putRaw.run(A, raw);
    assert.equal(readViews([A], options).states.has(A), false);
  }
  for (const raw of [
    '{"hasUnreadMessages":"0","lastUpdatedAt":"1"}',
    '{"hasUnreadMessages":0.0,"lastUpdatedAt":1.25}',
    '{"hasUnreadMessages":2,"lastUpdatedAt":9007199254740992}',
    '{"hasUnreadMessages":[],"lastUpdatedAt":{}}',
  ]) {
    putRaw.run(A, raw);
    assert.deepEqual(readViews([A], options), {
      selectedAgentId: null, states: new Map([[A, { hasUnreadMessages: null, lastUpdatedAtMs: null, isArchived: null }]]),
    });
  }
});

test("view reader performs no database access for disabled, invalid or unsafe sources", t => {
  const { options, databasePath } = fixture(t);
  let inspects = 0;
  const inspectDatabase = () => { inspects++; throw new Error("unavailable"); };
  const empty = { selectedAgentId: null, states: new Map() };
  assert.deepEqual(readViews([A], { ...options, enabled: false, inspectDatabase }), empty);
  assert.deepEqual(readViews([A, "../invalid"], { ...options, inspectDatabase }), empty);
  fs.symlinkSync(databasePath, databasePath + "-wal");
  assert.deepEqual(readViews([A], { ...options, inspectDatabase }), empty);
  assert.equal(inspects, 0);
});

test("Grok Build session.sqlite listingProjection overrides stale state.vscdb for view state and title", t => {
  const { options, put } = fixture(t);
  const homeDir = options.homeDir;
  put(A, { name: "Stale Title", hasUnreadMessages: true, lastUpdatedAt: 1_700_000_000_000 });
  const sessionPath = path.join(homeDir, ".grok", "agent-host-daemon", "sessions", A, "session.sqlite");
  fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
  fs.writeFileSync(sessionPath, "grok-session-fixture");
  const sessionDb = new DatabaseSync(":memory:");
  t.after(() => sessionDb.close());
  sessionDb.exec("CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)");
  sessionDb.prepare("INSERT INTO ItemTable VALUES (?, ?)").run(
    "agentHost:listingProjection",
    JSON.stringify({
      title: "Grok Live Title",
      isUnread: false,
      isArchived: false,
      updatedAtMs: 1_796_105_490_369,
      marksAtMs: 1_796_105_805_507,
    }),
  );
  const sql = [];
  const inspectDatabase = (target, inspect) => {
    if (target === sessionPath) {
      return inspect({ prepare(query) { sql.push(query); return sessionDb.prepare(query); } });
    }
    return options.inspectDatabase(target, inspect);
  };
  assert.deepEqual(readViews([A], { enabled: true, homeDir, inspectDatabase, isDatabaseBounded: sqliteFamilyIsBounded }), {
    selectedAgentId: null,
    states: new Map([[A, {
      hasUnreadMessages: 0,
      lastUpdatedAtMs: 1_796_105_490_369,
      isArchived: 0,
      marksAtMs: 1_796_105_805_507,
    }]]),
  });
  assert.doesNotMatch(sql.join("\n"), /title/i);
  assert.deepEqual(read([A], { enabled: true, homeDir, inspectDatabase, isDatabaseBounded: sqliteFamilyIsBounded }).get(A), {
    id: A,
    title: "Grok Live Title",
  });
});

test("Grok Build molten.log quota observer parses whitelisted resource_exhausted and success outcomes incrementally", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "grok-molten-quota-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const logPath = path.join(root, "Library", "Application Support", "Cursor", "molten", "logs", "molten.log");
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const nowMs = Date.parse("2026-12-01T07:05:00.000Z");
  const observer = createGrokMoltenQuotaObserver({ homeDir: root, now: () => nowMs });

  assert.equal(observer.observe({ enabled: false }).size, 0);

  fs.writeFileSync(logPath, [
    `2026-12-01T07:03:57.793Z [engine] info [composer] agent.turn.outcome {"conversation_id":"${A}","outcome":"error","error_code":"resource_exhausted"}`,
    `2026-12-01T07:04:00.000Z [engine] info [composer] agent.turn.outcome {"conversation_id":"${B}","outcome":"error","error_code":"other_error"}`,
    "",
  ].join("\n"));

  const first = observer.observe({ enabled: true });
  assert.deepEqual(first.get(A), {
    outcome: "resource_exhausted",
    timestampMs: Date.parse("2026-12-01T07:03:57.793Z"),
  });
  assert.equal(first.has(B), false);

  fs.appendFileSync(
    logPath,
    `2026-12-01T07:04:30.000Z [engine] info [composer] agent.turn.outcome {"conversation_id":"${A}","outcome":"success"}\n`,
  );
  const second = observer.observe({ enabled: true });
  assert.deepEqual(second.get(A), {
    outcome: "success",
    timestampMs: Date.parse("2026-12-01T07:04:30.000Z"),
  });
});
