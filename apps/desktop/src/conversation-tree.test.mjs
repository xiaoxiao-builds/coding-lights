import assert from 'node:assert/strict';
import test from 'node:test';
import { arrangeConversations } from './conversation-tree.ts';
const a='local_11111111-1111-4111-8111-111111111111';
const b='local_22222222-2222-4222-8222-222222222222';
const c='local_33333333-3333-4333-8333-333333333333';
const task=(id,host,project,meta)=>({task_id:id,project_id:project,agent:'claude-code',platform:'macos',client_surface:'desktop',claude_desktop_session_id:host,current_status:'running',current_color:'green',conversation:meta ? {id:host,...meta} : undefined});
test('exact parent links join visual trees across worktrees without changing original task identities',()=>{
 const parent=task('parent',a,'main',{title:'Main title'}),child=task('child',b,'copy',{title:'Child title',parent_id:a,relation:'side_session'});
 const input=[{project_id:'main',tasks:[parent]},{project_id:'copy',tasks:[child]}];
 const result=arrangeConversations(input);
 assert.equal(result.length,1);assert.equal(result[0].project_id,'main');
 assert.deepEqual(result[0].tasks,[parent,child]);assert.equal(result[0].conversation_roots[0].children[0].task,child);
 assert.equal(child.project_id,'copy');assert.equal(input[1].tasks[0],child);assert.equal(parent.claude_desktop_session_id,a);
});
test('a missing parent becomes a header without inventing an actionable task or status',()=>{
 const child=task('child',b,'copy',{title:'Branch',parent_id:a,parent_title:'Parent',relation:'fork'});
 const [result]=arrangeConversations([{project_id:'copy',tasks:[child]}]);const header=result.conversation_roots[0];
 assert.equal(header.title,'Parent');assert.equal(header.task,undefined);assert.equal(header.current_status,undefined);
 assert.equal(header.children[0].task,child);assert.deepEqual(result.tasks,[child]);
});
test('duplicate hosts and cycles never attach a branch to a guessed parent',()=>{
 const first=task('one',a,'p',{title:'One',parent_id:b,relation:'fork'}),second=task('two',b,'p',{title:'Two',parent_id:a,relation:'fork'});
 assert.equal(arrangeConversations([{project_id:'p',tasks:[first,second]}])[0].conversation_roots.length,2);
 const duplicate=task('duplicate',a,'p',{title:'Other'}),child=task('child',c,'p',{parent_id:a,relation:'side_session'});
 const result=arrangeConversations([{project_id:'p',tasks:[{...first,conversation:{id:a,title:'First'}},duplicate,child]}])[0];
 assert.equal(result.conversation_roots.length,3);assert.ok(result.conversation_roots.every(node=>node.children.length===0));
});
test('missing metadata and foreign providers retain their independent projection',()=>{
 const plain={...task('plain',a,'p',undefined),agent:'grok-build'};
 const p={project_id:'p',tasks:[plain]};assert.equal(arrangeConversations([p])[0],p);
});
test('metadata in another row never turns a terminal session into a nested desktop tree',()=>{
 const named=task('named',a,'p',{title:'Desktop'});
 const terminal={...task('terminal',b,'terminal',undefined),client_surface:'terminal',terminal_tty:'ttys007'};
 const result=arrangeConversations([{project_id:'p',tasks:[named]},{project_id:'terminal',tasks:[terminal]}]);
 const row=result.find(p=>p.project_id==='terminal');assert.equal(row.conversation_roots,undefined);assert.deepEqual(row.tasks,[terminal]);
});

test('all three providers use the same independent branch projection and keep original identities',()=>{
 for (const agent of ['claude-code','codex-desktop','grok-build']) {
  const parentId=agent==='claude-code'?a:a.slice(6), childId=agent==='claude-code'?b:b.slice(6);
  const make=(id,project,meta)=>({task_id:agent==='grok-build'?`grok-build-hook-${id}`:id,project_id:project,agent,
   platform:'macos',client_surface:'desktop',source:agent==='grok-build'?'grok_build_hook_stop':'codex-desktop-adapter',
   ...(agent==='claude-code'?{claude_desktop_session_id:id}:{}),generation:'a'.repeat(32),
   current_status:'running',current_color:'green',conversation:{id,...meta}});
  const parent=make(parentId,'main',{title:'Parent'}), child=make(childId,'copy',{title:'Branch',parent_id:parentId,relation:'branch'});
  child.current_status='waiting_confirm';child.current_color='yellow';
  const [result]=arrangeConversations([{project_id:'main',tasks:[parent]},{project_id:'copy',tasks:[child]}]);
  assert.equal(result.conversation_roots[0].children[0].task,child);
  assert.equal(child.project_id,'copy');assert.equal(child.current_color,'yellow');assert.equal(parent.current_color,'green');
 }
});
test('the same UUID on different providers cannot create a cross-tool parent link',()=>{
 const id=a.slice(6),childId=b.slice(6);
 const parent={task_id:id,project_id:'p',agent:'codex-desktop',platform:'macos',current_status:'running',current_color:'green',conversation:{id,title:'Codex'}};
 const child={...parent,task_id:`grok-build-hook-${childId}`,agent:'grok-build',source:'grok_build_hook_stop',conversation:{id:childId,title:'Grok Build',parent_id:id,relation:'side_session'}};
 const [result]=arrangeConversations([{project_id:'p',tasks:[parent,child]}]);
 assert.equal(result.conversation_roots.length,2);
 assert.equal(result.conversation_roots.find(node=>node.task===parent).children.length,0);
 const virtual=result.conversation_roots.find(node=>!node.task);assert.equal(virtual.children[0].task,child);
});
