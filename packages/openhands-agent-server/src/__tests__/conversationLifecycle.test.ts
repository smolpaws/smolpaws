import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { InMemorySecretStore } from '@smolpaws/openhands-agent';
import { afterEach, expect, test, vi } from 'vitest';
import { ConversationService } from '../conversationService.js';
import { ConversationLease, ConversationOwnershipLostError, leaseFileName } from '../conversationLease.js';
import { ConversationMetadataStore } from '../conversationMetadata.js';
import { startConversationRequestSchema, forkConversationRequestSchema } from '../models.js';
const roots:string[]=[],services:ConversationService[]=[];
const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(r=>{resolve=r;});return {promise,resolve};};
afterEach(async()=>{for(const service of services.splice(0))await service.close();for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});vi.restoreAllMocks();});
async function fixture(){const root=await mkdtemp(path.join(os.tmpdir(),'conversation-lifecycle-'));roots.push(root);const service=new ConversationService({persistenceDir:root,secretStore:new InMemorySecretStore(),maxConcurrentRuns:2});services.push(service);return service;}
function gateSave(id:string){const entered=deferred(),release=deferred();const original=ConversationMetadataStore.prototype.saveConversation;let calls=0;vi.spyOn(ConversationMetadataStore.prototype,'saveConversation').mockImplementation(async function(stored){if(stored.id===id&&++calls===1){entered.resolve();await release.promise;}return original.call(this,stored);});return {entered,release};}
function gateClaim(id:string){const entered=deferred(),release=deferred();const original=ConversationLease.prototype.claim;let calls=0;vi.spyOn(ConversationLease.prototype,'claim').mockImplementation(async function(){const result=await original.call(this);if(path.basename(this.conversationDir)===id&&++calls===1){entered.resolve();await release.promise;}return result;});return {entered,release};}
test('concurrent same-ID creation commits once and never replays initial input',async()=>{
 const service=await fixture(),id=randomUUID(),gate=gateClaim(id);
 const request=startConversationRequestSchema.parse({id,initial_message:{role:'user',content:'once',run:false}});
 const first=service.startConversation(request);await gate.entered.promise;
 const second=service.startConversation(request);await new Promise(resolve=>setImmediate(resolve));gate.release.resolve();
 const results=await Promise.all([first,second]);expect(results.map(r=>r.isNew).sort()).toEqual([false,true]);
 expect((await service.getEventService(id))!.events().filter(e=>e.kind==='MessageEvent')).toHaveLength(1);
});
test('concurrent forks to one destination have one winner and preserve its copied history',async()=>{
 const service=await fixture();const source=await service.startConversation(startConversationRequestSchema.parse({initial_message:{role:'user',content:'source',run:false}}));
 const id=randomUUID(),gate=gateClaim(id);const request=forkConversationRequestSchema.parse({id,reset_metrics:true});
 const first=service.forkConversation(source.info.id,request);await gate.entered.promise;
 const second=service.forkConversation(source.info.id,request);const rejected=expect(second).rejects.toThrow('already exists');await new Promise(resolve=>setImmediate(resolve));gate.release.resolve();
 expect((await first)?.id).toBe(id);await rejected;
 expect((await service.getEventService(id))!.events().filter(e=>e.kind==='MessageEvent')).toHaveLength(1);
});
test('failed initialization can retry the same destination and shutdown drains enrolled work',async()=>{
 const service=await fixture(),id=randomUUID();vi.spyOn(ConversationMetadataStore.prototype,'saveConversation').mockRejectedValueOnce(new Error('save failed'));
 await expect(service.startConversation(startConversationRequestSchema.parse({id}))).rejects.toThrow('save failed');vi.restoreAllMocks();
 const gate=gateSave(id),pending=service.startConversation(startConversationRequestSchema.parse({id}));await gate.entered.promise;
 let closed=false;const closing=service.close().then(()=>{closed=true;});await new Promise(resolve=>setImmediate(resolve));expect(closed).toBe(false);
 gate.release.resolve();expect((await pending).isNew).toBe(true);await closing;expect(closed).toBe(true);
 await expect(service.startConversation(startConversationRequestSchema.parse({id:randomUUID()}))).rejects.toThrow('closing');
});

// PORT: f621dab5 refuses metadata writes by a stale server before publishing their changes.
test.each(['patch', 'generated title', 'secrets'])('a refused %s write preserves committed metadata', async (operation) => {
  const service = await fixture();
  const id = randomUUID();
  await service.startConversation(startConversationRequestSchema.parse({ id, tags: { initial: 'yes' } }));
  const before = await service.getConversation(id);
  const eventService = (await service.getEventService(id))!;
  const directory = path.join(roots[0]!, id);
  const metadataFile = path.join(directory, 'meta.json');
  const diskBefore = await readFile(metadataFile, 'utf8');
  const leaseFile = path.join(directory, leaseFileName);
  const lease = JSON.parse(await readFile(leaseFile, 'utf8'));
  await writeFile(leaseFile, JSON.stringify({ ...lease, owner_instance_id: 'successor', generation: lease.generation + 1 }));
  const set = vi.spyOn(InMemorySecretStore.prototype, 'set');

  const pending = operation === 'patch' ? service.updateConversation(id, { title: 'uncommitted', tags: { invalid: 'yes' } })
    : operation === 'generated title' ? service.generateConversationTitle(id, 50)
    : eventService.updateSecrets({ TEST_TOKEN: 'fixture' });
  await expect(pending).rejects.toBeInstanceOf(ConversationOwnershipLostError);
  expect(await service.getConversation(id)).toEqual(before);
  expect(await readFile(metadataFile, 'utf8')).toBe(diskBefore);
  expect(set).not.toHaveBeenCalled();
});

test('a failed secret write stops subsequent writes before the guard releases', async () => {
  const service = await fixture();
  const id = randomUUID();
  await service.startConversation(startConversationRequestSchema.parse({ id }));
  const eventService = (await service.getEventService(id))!;
  const set = vi.spyOn(InMemorySecretStore.prototype, 'set').mockRejectedValueOnce(new Error('store unavailable'));
  const remove = vi.spyOn(InMemorySecretStore.prototype, 'delete');
  await expect(eventService.updateSecrets({ FIRST: 'one', SECOND: 'two', THIRD: null })).rejects.toThrow('store unavailable');
  expect(set).toHaveBeenCalledTimes(1);
  expect(remove).not.toHaveBeenCalled();
  const metadata = JSON.parse(await readFile(path.join(roots[0]!, id, 'meta.json'), 'utf8'));
  expect(metadata.secret_names).toEqual([]);
});

test('queued metadata patches apply to the last committed version', async () => {
  const service = await fixture();
  const id = randomUUID();
  await service.startConversation(startConversationRequestSchema.parse({ id }));
  const gate = gateSave(id);
  const title = service.updateConversation(id, { title: 'first' });
  await gate.entered.promise;
  const tags = service.updateConversation(id, { tags: { second: 'yes' } });
  try {
    expect(await service.getConversation(id)).toMatchObject({ title: null, tags: {} });
  } finally {
    gate.release.resolve();
    await Promise.all([title, tags]);
  }
  const expected = { title: 'first', tags: { second: 'yes' } };
  expect(await service.getConversation(id)).toMatchObject(expected);
  expect(JSON.parse(await readFile(path.join(roots[0]!, id, 'meta.json'), 'utf8'))).toMatchObject(expected);
});
