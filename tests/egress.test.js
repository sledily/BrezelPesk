import test from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import { PersistentRooms } from '../src/persistent-rooms.js';
import { NotificationDelivery } from '../src/notifications.js';
import { cloneForStorage } from '../src/rooms.js';
import { defaultLimits } from '../src/room-storage.js';
import { backupDatabase } from '../test-support/postgres-backup.js';
import { publishedUndoFixture } from '../test-support/published-undo.js';

const id = () => randomBytes(24).toString('hex');
const time = Date.parse('2026-12-12T12:00:00Z');
const now = () => new Date(time);
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const limits = {...defaultLimits, maxGames:32};

// Measure actual result rows from the same SQL used in production, including
// transaction queries. This excludes PostgreSQL/TLS protocol overhead and the
// separate HTTP responses between Render and the browser.
function meter(storage) {
  const pool = storage.pool, results = [];
  const query = run => async (...args) => {
    const result = await run(...args);
    results.push({sql:args[0], bytes:bytes(result.rows), fullRecords:
      result.rows.filter(row => row.data?.room).length});
    return result;
  };
  storage.pool = {
    query:query(pool.query.bind(pool)), end:pool.end.bind(pool),
    connect:async () => {
      const client = await pool.connect();
      return {query:query(client.query.bind(client)), release:client.release.bind(client)};
    },
  };
  return {results, reset:() => {results.length=0;},
    get bytes() {return results.reduce((sum,row) => sum+row.bytes,0);},
    get fullRecords() {return results.reduce((sum,row) => sum+row.fullRecords,0);}};
}
async function saveFixture(db, count=2, options={}) {
  const f = publishedUndoFixture(count, options);
  const data = {room:cloneForStorage(f.core.get(f.host.code)), receipts:{}, audit:[], archive:null};
  await db.transact(f.host.code, async () => ({write:data}));
  return {...f, data};
}
async function fingerprints(db) {
  return (await db.pool.query('SELECT code, version, md5(data::text) AS checksum FROM dendarv_rooms ORDER BY code')).rows;
}
function subscription() {
  const key=createECDH('prime256v1');key.generateKeys();
  return {endpoint:'https://fcm.googleapis.com/fcm/send/'+id(),keys:{
    p256dh:key.getPublicKey().toString('base64url'),auth:randomBytes(16).toString('base64url')}};
}

for (const count of [2,4]) test(`${count}-player games: twelve polling participants and maintenance do not repeatedly download saved histories`, async t => {
  const db=(await backupDatabase(t,limits)).source;
  const games=[];
  for(let i=0;i<12/count;i++)games.push(await saveFixture(db,count,{code:'EGRE'+String(i+2)+'A'}));
  const before=await fingerprints(db), measured=meter(db), service=new PersistentRooms(db,{now});
  const delivery=new NotificationDelivery(db,{send:async()=>assert.fail('No game opted in'),publicOrigin:'https://game.example'});
  for(const f of games)for(const person of Object.values(f.players))await service.view(f.host.code,person.token);
  assert.equal(measured.fullRecords,games.length,'one full record per room warms every participant’s cache');
  measured.reset();
  let baselineBytes=0,polls=0;
  for(let cycle=0;cycle<10;cycle++) {
    for(const f of games) {
      for(const person of Object.values(f.players)) {
        const view=await service.view(f.host.code,person.token);
        assert.equal(view.viewer.role,'PLAYER');
        assert.deepEqual(view.game.players[view.viewer.seat].resource_hand_ids,
          f.data.room.committed_state.players[view.viewer.seat].resource_hand_ids);
        baselineBytes+=bytes([{data:f.data}]);polls++;
      }
      await service.summary(f.host.code,f.host.token);
    }
    assert.equal(await service.processDeadlines(),false);
    assert.equal(await service.processArchives(),false);
    assert.equal(await delivery.process(),false);
    assert.equal((await service.adminInventory()).rooms.length,games.length);
  }
  const exported=await service.export(games[0].host.code,games[0].host.token);
  const seed=exported.state.seed;exported.state.seed='edited export';
  assert.equal((await service.export(games[0].host.code,games[0].host.token)).state.seed,seed,
    'editing an exported object cannot change the cached saved position');
  assert.equal((await service.archiveFiles()).length,1,'active games are not downloaded to build an empty archive collection');
  assert.equal(measured.fullRecords,0,'unchanged reads and idle workers transfer no full room documents');
  assert.ok(measured.bytes<baselineBytes*0.02,'returned SQL data is at least 98% smaller than one full read per poll');
  t.diagnostic(JSON.stringify({players:12,rooms:games.length,player_count:count,polls,
    baseline_full_read_bytes:baselineBytes,optimized_result_row_bytes:measured.bytes,
    reduction_percent:Number((100*(1-measured.bytes/baselineBytes)).toFixed(3)),
    excludes:'PostgreSQL/TLS protocol overhead and browser HTTP traffic'}));
  assert.deepEqual(await fingerprints(db),before,'polling, listings and idle maintenance do not rewrite any saved game');
});

test('version checks observe other processes’ private Undo, subscription changes and seat recovery without leaking cached views', async t => {
  const db=(await backupDatabase(t)).source, f=await saveFixture(db,2,{publish:false,phase:'RECRUIT'}), code=f.host.code;
  const observer=new PersistentRooms(db,{now,notificationsEnabled:true});
  const writer=new PersistentRooms(db,{now,notificationsEnabled:true});
  const before=await observer.view(code,f.host.token);
  const publicBefore=await observer.view(code,f.players.BLACK.token);
  assert.equal(before.game.players.WHITE.court_noble_ids.length,1);
  assert.deepEqual(publicBefore.game.players.WHITE.court_noble_ids,[]);
  const measured=meter(db), current=await writer.view(code,f.host.token);
  measured.reset();
  await writer.mutate('undo',code,f.host.token,{unlimited:true,expectedRevision:current.viewer.private_revision,
    expectedGameRevision:current.viewer.game_revision},id());
  assert.equal(measured.fullRecords,1,'accepted actions read the locked record once, without an extra deadline preflight');
  const own=await observer.view(code,f.host.token), other=await observer.view(code,f.players.BLACK.token);
  assert.ok(own.viewer.private_revision>before.viewer.private_revision);
  assert.equal(own.game.units_by_id['U-W-001'].square,'a1');
  assert.equal(other.game.units_by_id['U-W-001'].square,'a1');
  const tapped=f.beforeMove.players.WHITE.resource_hand_ids.find(id=>f.beforeMove.resources_by_id[id].tapped);
  assert.equal(own.game.resources_by_id[tapped].tapped,true);
  assert.equal(other.game.resources_by_id[tapped].tapped,false,'another player’s cached view keeps the unpublished payment private');
  assert.equal(other.game.command_log,undefined);assert.equal(other.game.seed,undefined);
  assert.deepEqual(other.game.players.WHITE.court_noble_ids,[]);
  const revision=own.room.revision;
  const subscribed=await writer.mutate('notifications',code,f.host.token,
    {subscription:subscription(),expectedRevision:own.viewer.private_revision},id());
  assert.equal(subscribed.room.revision,revision,'notification writes do not advance the public game revision');
  assert.equal((await observer.view(code,f.host.token)).viewer.notifications_enabled,true,'database row version still refreshes the cache');
  const token=id();
  await writer.mutate('recover',code,null,{recoveryCode:f.host.recoveryCode,token},id());
  assert.equal((await observer.view(code,f.host.token)).viewer.role,'SPECTATOR');
  const recovered=await observer.view(code,token);
  assert.equal(recovered.viewer.role,'PLAYER');assert.equal(recovered.viewer.notifications_enabled,false);
  assert.deepEqual(recovered.game.units_by_id,own.game.units_by_id);
});

test('a cached future ballot uses metadata-only maintenance and expires exactly once across competing readers', async t => {
  const db=(await backupDatabase(t)).source, f=await saveFixture(db,4), code=f.host.code;
  let clock=time;
  const writer=new PersistentRooms(db,{now:()=>new Date(clock)});
  const initial=await writer.view(code,f.players.RED.token);
  const resigned=await writer.mutate('resign',code,f.players.RED.token,
    {confirmed:true,expectedRevision:initial.viewer.private_revision},id());
  assert.ok(resigned.game.pending_resignation);
  const observer=new PersistentRooms(db,{now:()=>new Date(clock)});
  await observer.view(code,f.host.token);
  const measured=meter(db);
  assert.equal(await observer.processDeadlines(),true);
  assert.equal(measured.fullRecords,0,'checking a future deadline does not download the game');
  clock=Date.parse(resigned.game.pending_resignation.deadline);
  const [view]=await Promise.all([observer.view(code,f.host.token),writer.processDeadlines()]);
  assert.equal(view.game.pending_resignation,null);
  const saved=await db.read(code);
  assert.equal(saved.room.committed_state.event_log.filter(e=>e.type==='ResignationResolved').length,1);
  const before=await fingerprints(db);measured.reset();
  assert.equal(await observer.processDeadlines(),false);
  assert.equal(measured.fullRecords,0);
  assert.deepEqual(await fingerprints(db),before);
});

test('idle notification discovery accepts older absent or null job maps and excludes sent jobs', async t => {
  const db=(await backupDatabase(t)).source;
  for(const [index,jobs] of [undefined,null,{}, {previous:{status:'sent'}}].entries()) {
    const f=await saveFixture(db,2,{code:'NOTI'+String(index+2)+'A'});
    if(index)await db.transact(f.host.code,async data=>{
      data.notifications={subscriptions:{},jobs};return {write:data};
    });
  }
  const measured=meter(db), delivery=new NotificationDelivery(db,{send:async()=>assert.fail('Nothing is pending'),publicOrigin:'https://game.example'});
  assert.equal(await delivery.process(),false);
  assert.equal(measured.fullRecords,0);
  assert.ok(measured.bytes<100);
});

test('a failed version check never serves stale cached state, and a removed row is not resurrected', async t => {
  const db=(await backupDatabase(t)).source, f=await saveFixture(db), service=new PersistentRooms(db,{now});
  await service.view(f.host.code,f.host.token);
  const query=db.pool.query.bind(db.pool);
  db.pool.query=async()=>{throw new Error('injected disconnected database');};
  await assert.rejects(()=>service.view(f.host.code,f.host.token),/disconnected database/);
  db.pool.query=query;
  await db.pool.query('DELETE FROM dendarv_rooms WHERE code=$1',[f.host.code]);
  await assert.rejects(()=>service.view(f.host.code,f.host.token),e=>e.code==='ROOM_NOT_FOUND');
});
