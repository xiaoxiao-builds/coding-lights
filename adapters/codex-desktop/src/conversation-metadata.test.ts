import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readCodexConversationPresentations } from "./conversation-metadata.js";

const A = "00000006-0000-4000-8000-000000000006";
const B = "00000009-0000-4000-8000-000000000009";
const binding = {
  identityKey: createHash("sha256").update(JSON.stringify(["chatgpt", "fixture-account", "fixture-user"])).digest("hex"),
  hostKey: `local:${createHash("sha256").update(JSON.stringify(["local", "local", null])).digest("hex")}`,
};
const row = (id: string, values = {}) => ({id, name: "Fixture conversation", creator_account_id: "fixture-account", creator_user_id: "fixture-user", ...values});
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-display-fixture-"));
  const databasePath = path.join(root, "state_5.sqlite"); fs.writeFileSync(databasePath, "fixture-only");
  const reads: string[] = [], statements: string[] = [];
  const rows = new Map<string, unknown>([[A,row(A)], [B,row(B,{name:"Branch conversation",attached_thread_parent_id:A})]]);
  const columns = ["id", "name", "creator_account_id", "creator_user_id", "attached_thread_parent_id"];
  const primaryKey: Record<string, number> = {id: 1};
  const options = {enabled:true, databasePath, readBinding:()=>binding,
    inspectSnapshot: (_path: string, inspect: (database: any)=>any) => inspect({prepare(sql:string){
      statements.push(sql);
      return {all:()=>columns.map(name=>({name,pk:primaryKey[name] ?? 0})),get:(id:string)=>{reads.push(id);return rows.get(id);}};
    }})};
  return {root,rows,reads,columns,primaryKey,options,statements,cleanup:()=>fs.rmSync(root,{recursive:true,force:true})};
}

test("disabled or no current ids reads neither binding nor SQLite",()=>{
  const options={enabled:false,readBinding:()=>{throw Error("must not read");}};
  assert.equal(readCodexConversationPresentations([A], options).size,0);
  assert.equal(readCodexConversationPresentations([], {...options,enabled:true}).size,0);
});
test("only current exact id and direct parent are selected; content columns never queried",()=>{
  const f=fixture();try {
    assert.deepEqual(f.options.enabled && readCodexConversationPresentations([B],f.options).get(B),{id:B,title:"Branch conversation",parent_id:A,parent_title:"Fixture conversation",relation:"branch"});
    assert.deepEqual(f.reads,[B,A]);
    assert.doesNotMatch(f.statements.join("\n"),/preview|rollout|\bsource\b|first_user|SELECT \*/u);
  }finally{f.cleanup();}
});
test("account mismatch or identity change never returns names",()=>{
  const f=fixture();try {
    f.rows.set(B,row(B,{creator_user_id:"another-user"}));
    assert.equal(readCodexConversationPresentations([B],f.options).get(B),null);
    f.rows.set(B,row(B));let count=0;
    assert.equal(readCodexConversationPresentations([B],{...f.options,readBinding:()=>++count===1?binding:null}).get(B),null);
    assert.equal(readCodexConversationPresentations([B],{...f.options,readBinding:()=>({...binding,hostKey:"remote:other"})}).get(B),null);
  }finally{f.cleanup();}
});
test("parent must be same account and exact valid independent id",()=>{
  const f=fixture();try {
    f.rows.set(A,row(A,{creator_account_id:"other-account"}));
    assert.deepEqual(readCodexConversationPresentations([B],f.options).get(B),{id:B,title:"Branch conversation"});
    for (const parent of [B,"invalid",[A]]) {
      f.rows.set(B,row(B,{attached_thread_parent_id:parent}));
      assert.deepEqual(readCodexConversationPresentations([B],f.options).get(B),{id:B,title:"Fixture conversation"});
    }
  }finally{f.cleanup();}
});
test("schema gaps do not fall back to legacy title or body preview",()=>{
  const f=fixture();try {
    f.columns.pop();
    assert.deepEqual(readCodexConversationPresentations([B],f.options).get(B),{id:B,title:"Branch conversation"});
    f.columns.splice(f.columns.indexOf("name"),1);
    assert.equal(readCodexConversationPresentations([B],f.options).get(B),null);
  }finally{f.cleanup();}
});
test("nonprimary, view-like or composite ids fail before querying any rows",()=>{
  const f=fixture();try {
    for (const keys of [{id:0}, {name:1}, {id:1,name:2}]) {
      for (const key of Object.keys(f.primaryKey)) delete f.primaryKey[key];
      Object.assign(f.primaryKey,keys);
      assert.equal(readCodexConversationPresentations([B],f.options).get(B),null);
      assert.deepEqual(f.reads,[]);
      assert.ok(f.statements.every(sql=>sql === "PRAGMA table_info(threads)"));
    }
  }finally{f.cleanup();}
});
test("names are bounded UTF16 and controls rejected; failure returns absence",()=>{
  const f=fixture();try {
    f.rows.set(A,row(A,{name:"😀".repeat(100)}));
    assert.equal(readCodexConversationPresentations([A],f.options).get(A)?.title,"😀".repeat(64));
    f.rows.set(A,row(A,{name:"do\nnot show"}));
    assert.equal(readCodexConversationPresentations([A],f.options).get(A),null);
    assert.equal(readCodexConversationPresentations([A],{...f.options,inspectSnapshot:()=>{throw Error("failure");}}).get(A),null);
    assert.equal(readCodexConversationPresentations(Array.from({length:33},(_,i)=>`${i.toString().padStart(8,"0")}-1234-4234-8234-123456789abc`),f.options).size,33);
  }finally{f.cleanup();}
});
test("symlink source rejected before snapshot and no alternate DB guessed",()=>{
  const f=fixture();try {
    const original=f.options.databasePath;fs.renameSync(original,original+".original");fs.symlinkSync(original+".original",original);
    assert.equal(readCodexConversationPresentations([A],{...f.options,inspectSnapshot:()=>{throw Error("must not open");}}).get(A),null);
  }finally{f.cleanup();}
});

test("actual SQL bounds returned text and cannot consume body columns",()=>{
  const f=fixture();try {
    fs.unlinkSync(f.options.databasePath);
    const db=new DatabaseSync(f.options.databasePath);
    try {
      db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, creator_account_id TEXT, creator_user_id TEXT, attached_thread_parent_id TEXT, body TEXT)");
      db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?)").run(A,"x".repeat(100_000),"fixture-account","fixture-user",null,"PRIVATE_BODY_SENTINEL");
      const returned: unknown[]=[];
      const inspectSnapshot=(_path: string,inspect: (database:any)=>any)=>inspect({prepare(sql:string){
        assert.doesNotMatch(sql,/body|preview|rollout|first_user|\bsource\b/u);
        const statement=db.prepare(sql);
        return {all:()=>statement.all(),get:(id:string)=>{const value=statement.get(id);returned.push(value);return value;}};
      }});
      assert.equal(readCodexConversationPresentations([A],{...f.options,inspectSnapshot}).get(A),null);
      assert.equal((returned[0] as {name:string}).name.length,2049);
      assert.doesNotMatch(JSON.stringify(returned),/PRIVATE_BODY_SENTINEL/u);
      db.prepare("UPDATE threads SET name = ?, creator_user_id = ? WHERE id = ?").run("Valid name","y".repeat(100_000),A);
      assert.equal(readCodexConversationPresentations([A],{...f.options,inspectSnapshot}).get(A),null);
      assert.equal((returned[1] as {creator_user_id:string}).creator_user_id.length,257);
    }finally {db.close();}
  }finally{f.cleanup();}
});

test("guardian_review and subagent rows never expose internal names as conversation titles",()=>{
  const C="0000000c-0000-4000-8000-00000000000c";
  const f=fixture();try {
    f.columns.push("thread_source");
    f.rows.set(A,row(A,{name:"Guardian review",thread_source:"guardian_review"}));
    f.rows.set(C,row(C,{name:"Subagent worker",thread_source:"subagent"}));
    f.rows.set(B,row(B,{name:"Standalone draft",thread_source:"user",attached_thread_parent_id:null}));
    const result=readCodexConversationPresentations([A,B,C],f.options);
    assert.equal(result.get(A),null);
    assert.equal(result.get(C),null);
    assert.deepEqual(result.get(B),{id:B,title:"Standalone draft"});
  }finally{f.cleanup();}
});
