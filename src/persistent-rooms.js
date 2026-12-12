import { createHash } from 'node:crypto';
import { RoomStore, RoomError, tokenHash, identifySeat, cloneForStorage } from './rooms.js';
import { formatGameRecord } from './notation.js';
import {syncNotifications,setSubscription} from './notifications.js';
import { validateInvariants } from './rules.js';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (code, message, status = 400) => { throw new RoomError(code, message, status); };
const codeOf = code => {
  const value = String(code).toUpperCase();
  if (!/^[A-Z2-9]{6}$/.test(value)) fail('INVALID_ROOM_CODE', 'Enter a valid room code');
  return value;
};
function secret(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(value)) fail('INVALID_CREDENTIAL', 'A fresh random credential is required');
  return value;
}
function requestId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{24,128}$/.test(value)) fail('REQUEST_ID_REQUIRED', 'A unique request identity is required');
  return value;
}
function makeCode(key) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from(Buffer.from(hash(key), 'hex').subarray(0,6), value => alphabet[value & 31]).join('');
}
export function gameRecord(room) {
  return { file_type: 'DENDARV_GAME_RECORD', schema_version: 2, code: room.code, status: room.status,
    name: room.name ?? `Game ${room.code}`,
    ended_at: room.ended_at ?? null,
    seats: Object.fromEntries(room.seat_order.map(seat => [seat, { name: room.seats[seat]?.name }])),
    state: room.draft_state ?? room.committed_state, published_state: room.committed_state };
}

export class PersistentRooms {
  constructor(storage, { now = () => new Date(), notificationsEnabled = false } = {}) {
    this.storage = storage; this.now = now; this.paused = false;
    this.presence = new Map(); this.spectators = new Map(); this.archiveFailures = new Map();
    this.cache = new Map();
    this.notificationsEnabled=notificationsEnabled;this.notificationPresence=new Map();
  }
  reducer(data) {
    const core = new RoomStore({ now: this.now });
    if (data) {
      if (data.room.schema_version !== 2 || !data.receipts || !Array.isArray(data.audit)) throw new Error('Unsupported room storage schema');
      for (const state of [data.room.committed_state, data.room.draft_state]) {
        if (state && validateInvariants(state).length) throw new Error('Stored game invariant failure');
      }
      core.rooms[data.room.code] = structuredClone(data.room);
    }
    core.spectators = this.spectators;
    return core;
  }
  project(data, token, spectatorId) {
    const core = this.reducer(data), room = core.get(data.room.code);
    const seat = identifySeat(room, token);
    if (seat) this.presence.set(`${room.code}:${seat}`, this.now().toISOString());
    for (const s of room.seat_order) if (room.seats[s]) room.seats[s].last_seen_at = this.presence.get(`${room.code}:${s}`);
    const result = core.view(room.code, token, spectatorId);
    result.viewer.saving_paused = this.paused;
    const sub=data.notifications?.subscriptions[room.seats[seat]?.participant_id];
    result.viewer.notifications_enabled=Boolean(sub && sub.token_hash===tokenHash(token));
    return result;
  }
  async readRoom(code) {
    // Validate the database row version on every read. Only a changed version
    // transfers the full record, including private state, receipts and history.
    if (this.storage.snapshot) {
      const cached = this.cache.get(code);
      const current = await this.storage.snapshot(code, cached?.version ?? null);
      if (current) {
        const data = current.data ?? cached?.data;
        this.cache.set(code, { version: current.version, data });
        return data;
      }
      this.cache.delete(code);
      return null;
    }
    return this.storage.read(code);
  }
  async view(code, token, spectatorId, visible = false) {
    code = codeOf(code);
    const data = await this.reconcileDeadline(code);
    if (!data) fail('ROOM_NOT_FOUND', 'No online room has that code', 404);
    const person=this.reducer(data).get(code).seats[identifySeat(data.room,token)];
    if(person) {
      const key=`${code}:${person.participant_id}:${tokenHash(token)}`;
      if(visible) this.notificationPresence.set(key,this.now().getTime());else this.notificationPresence.delete(key);
    }
    return this.project(data, token, spectatorId);
  }
  async summary(code, token) {
    // Listing remembered games must not announce presence or fetch private game
    // contents into the browser merely to render a link.
    const data = await this.reconcileDeadline(codeOf(code));
    if (!data) fail('ROOM_NOT_FOUND', 'No online room has that code', 404);
    const view = this.reducer(data).view(data.room.code, token);
    return { code: view.room.code, name: view.room.name, status: view.room.status,
      players: view.room.seating_mode === 'RANDOM' && view.room.status === 'LOBBY'
        ? view.room.participants.map(p => ({seat:null, name:p.name}))
        : Object.entries(view.room.seats).filter(([, p]) => p).map(([seat, p]) => ({ seat, name: p.name })),
      ...view.room.summary, seat: view.viewer.seat,
      is_your_turn: view.viewer.is_your_turn, needs_recovery: view.viewer.role !== 'PLAYER' };
  }
  async mutate(action, code, token, body = {}, id) {
    requestId(id);
    const credentials = body.credentials;
    if (['create','join'].includes(action)) { secret(credentials?.token); secret(credentials?.recoveryCode); }
    if (action === 'recover') { secret(body.recoveryCode); secret(body.token); }
    const principal = ['create','join'].includes(action) ? credentials.token : action === 'recover' ? body.recoveryCode : token;
    secret(principal);
    const receiptId = hash([tokenHash(principal), id]);
    const fingerprint = hash([action, code, body]);
    code = action === 'create' ? makeCode([credentials.token, id]) : codeOf(code);
    // Deadline reconciliation is already part of the locked transaction below;
    // a separate preflight would download the same full record a second time.
    try {
      const result = await this.storage.transact(code, async stored => {
        let data = stored ? structuredClone(stored) : null;
        if (!data && action !== 'create') fail('ROOM_NOT_FOUND', 'No online room has that code', 404);
        if (data?.room.status === 'DELETED') fail('ARCHIVE_DELETED','The administrator deleted this game record',410);
        const old = data?.receipts[receiptId];
        // Leaving revokes the caller's seat; cancellation closes ordinary views.
        // The exact recorded request may still acknowledge its durable outcome.
        if (old && old.fingerprint === fingerprint && ['leave', 'cancel'].includes(action)) return { result: { code, [action === 'leave' ? 'left' : 'cancelled']: true } };
        if (data?.room.status === 'CANCELLED') fail('ROOM_CANCELLED', 'This unstarted room was cancelled', 410);
        const core = this.reducer(data);
        if(data && core.expireBallot(code)) {
          const before=data.room;data.room=cloneForStorage(core.get(code));
          syncNotifications(before,data,this.now().getTime());
          return {write:data,result:{deadline_reconciled:true}};
        }
        // Revalidate current control BEFORE replaying an earlier receipt.
        if (data && !['create','join','recover'].includes(action) && !identifySeat(data.room, token)) {
          fail('SESSION_REPLACED', 'This seat is controlled by another session. Recover it to take control.', 403);
        }
        if (data && action === 'recover' && !data.room.seat_order.some(s => data.room.seats[s]?.recovery_hash === tokenHash(body.recoveryCode))) {
          fail('RECOVERY_DENIED', 'The recovery code does not match a seat', 403);
        }
        if (old && old.fingerprint !== fingerprint) fail('REQUEST_REUSED', 'A request identity cannot be reused for different data', 409);
        if (!old) {
          if (action !== 'create' && !['join','recover'].includes(action)) {
            const view = core.view(code, token);
            if (action === 'undo' && body.unlimited === true
              && (!Number.isSafeInteger(body.expectedGameRevision) || body.expectedGameRevision !== view.viewer.game_revision)) {
              fail('STALE_VIEW', 'The game changed. Refresh before using Undo.', 409);
            }
            if (!Number.isSafeInteger(body.expectedRevision) || body.expectedRevision !== view.viewer.private_revision) {
              fail('STALE_VIEW', 'The game changed. Refresh before acting.', 409);
            }
          }
          if (action === 'create') {
            if (data) fail('ROOM_CODE_COLLISION', 'Please create the room again with a fresh request', 409);
            core.codeFactory = () => code;
            core.create({ ...body, seed: undefined }); // online outcomes are never seeded by a player
          } else if (action === 'join') {
            if (identifySeat(data.room, token)) fail('ALREADY_JOINED', 'This browser already has a place in the room', 409);
            core.join(code, body);
          }
          else if (action === 'recover') core.recover(code, body);
          else if (action === 'command') core.command(code, token, body.command);
          else if (action === 'abandon') {
            const room = core.get(code);
            if (identifySeat(room, token) !== room.host_seat) fail('HOST_REQUIRED','Only the host or administrator may abandon a game',403);
            if (body.confirmed !== true || room.status !== 'ACTIVE') fail('CONFIRM_REQUIRED','Confirm abandonment of a started game',409);
            room.status = 'ABANDONED'; room.ended_at = this.now().toISOString(); room.revision += 1;
          }
          else if (['assign','remove','leave','cancel'].includes(action)) core.lobby(code, token, action, body);
          else if (action==='notifications') {
            if(body.subscription!==null && !this.notificationsEnabled) fail('NOTIFICATIONS_UNAVAILABLE','Browser notifications are not configured on this server',409);
            if(body.subscription!==null && !['LOBBY','ACTIVE'].includes(data.room.status)) fail('MATCH_TERMINAL','This game is read-only',409);
            data.room=cloneForStorage(core.get(code));
            setSubscription(data,identifySeat(data.room,token),tokenHash(token),body.subscription);
          }
          else if (['resign','vote'].includes(action)) core.lifecycle(code,token,action,body);
          else if (action === 'rename') core.rename(code, token, body);
          else if (action === 'undo') core.undo(code, token, body);
          else if (['start','pass'].includes(action)) core[action](code, token);
          else fail('UNKNOWN_ACTION', 'Unknown room action', 404);
          const room = cloneForStorage(core.get(code));
          data ??= { room, receipts: {}, archive: null, audit: [] };
          data.room = room;
          if (action === 'undo' && body.unlimited === true) {
            data.archive = null;
            data.audit.push({ action: 'UNDO_GAME', ...room.last_game_undo });
          }
          syncNotifications(stored?.room,data,this.now().getTime());
          if (action === 'abandon') data.audit.push({ action: 'ABANDON', actor: 'HOST', at: room.ended_at });
          if (action === 'undo' && body.published === true) data.audit.push({
            action: 'UNDO_PUBLICATION', ...room.last_published_undo,
          });
          data.receipts[receiptId] = { fingerprint, accepted_at: this.now().toISOString() };
          if (['COMPLETE','ABANDONED'].includes(room.status) && !data.archive) {
            data.archive = { status: 'pending', record: gameRecord(room), attempts: 0, next_attempt: 0 };
          }
        }
        if (['leave','cancel'].includes(action)) return { write: data, result: { code, [action === 'leave' ? 'left' : 'cancelled']: true } };
        let responseToken = token;
        if (['create','join'].includes(action)) responseToken = credentials.token;
        if (action === 'recover') responseToken = body.token;
        // A lost recovery response may be retried, but never restores a superseded session.
        if (!identifySeat(data.room, responseToken)) fail('SESSION_REPLACED', 'This session has been replaced; recover the seat again', 403);
        const view = this.project(data, responseToken);
        const result = ['create','join','recover'].includes(action)
          ? { code, token: responseToken, recoveryCode: credentials?.recoveryCode ?? body.recoveryCode,
              seat: view.viewer.seat, view }
          : view;
        return { write: old ? null : data, result };
      });
      this.paused = false;
      this.cache.delete(code);
      if(result.deadline_reconciled) return this.mutate(action,code,token,body,id);
      if ((result.view ?? result).viewer) (result.view ?? result).viewer.saving_paused = false;
      return result;
    } catch (error) {
      if (error instanceof RoomError) { if (error.code === 'STORAGE_CAPACITY' && action !== 'create') this.paused = true; throw error; }
      this.paused = true;
      throw new RoomError('SAVE_UNAVAILABLE', 'Saving is unavailable. The request may have been saved; retry the same request after reconnecting.', 503);
    }
  }
  async reconcileDeadline(code) {
    const snapshot=await this.readRoom(code);
    const ballot=snapshot?.room.committed_state?.pending_resignation;
    if(snapshot?.room.status!=='ACTIVE' || !ballot || this.now().getTime()<Date.parse(ballot.deadline)) return snapshot;
    try {
      await this.storage.transact(code,async current=>{
        if(!current) return {result:null};
        const core=this.reducer(current);
        if(!core.expireBallot(code)) return {result:null};
        const next=structuredClone(current);next.room=cloneForStorage(core.get(code));
        syncNotifications(current.room,next,this.now().getTime());
        return {write:next,result:null};
      });
      this.cache.delete(code);this.paused=false;
      return await this.readRoom(code);
    } catch(error) {
      this.paused=true;
      if(error instanceof RoomError) throw error;
      fail('SAVE_UNAVAILABLE','The deadline result could not be saved. Reconnect to retry safely.',503);
    }
  }
  notificationPresent(code,person,tokenHash) {
    const now=this.now().getTime();
    for(const [key,time] of this.notificationPresence) if(now-time>45000) this.notificationPresence.delete(key);
    return now-(this.notificationPresence.get(`${code}:${person}:${tokenHash}`)??0)<45000;
  }
  async processDeadlines() {
    let pending=false;
    for(const {code,deadline} of await this.storage.pendingDeadlines()) {
      if(this.now().getTime()<Date.parse(deadline)) {pending=true;continue;}
      try {
        const data=await this.reconcileDeadline(code);
        if(data?.room.status==='ACTIVE' && data.room.committed_state?.pending_resignation) pending=true;
      } catch {pending=true;}
    }
    return pending;
  }
  async export(code, token) {
    const data = await this.reconcileDeadline(codeOf(code));
    if (!data) fail('ROOM_NOT_FOUND','No online room has that code',404);
    if (!identifySeat(data.room, token)) fail('PARTICIPANT_REQUIRED','An authenticated participant is required',403);
    this.project(data, token); // includes terminal access expiry
    return structuredClone(gameRecord(data.room));
  }
  async adminInventory() {
    const rows = (await this.storage.inventory({details:true})).map(row => ({...row,
      archive_failure: this.archiveFailures.get(row.code) ?? null}));
    return { rooms: rows.sort((a,b)=>a.code.localeCompare(b.code)), limits: this.storage.limits };
  }
  async archiveFiles() {
    // Terminal snapshots are immutable. Read the collection without changing retention
    // or receipts. A pending formatter is retried here for download only, never saved.
    const records = [];
    for (const {code,status} of await this.storage.inventory({details:true})) {
      if (!['COMPLETE','ABANDONED'].includes(status)) continue;
      const data = await this.readRoom(code);
      if (!['COMPLETE','ABANDONED'].includes(data?.room.status)) continue;
      if (!data.archive?.record) fail('ARCHIVE_UNAVAILABLE',`Archive ${code} needs administrator attention`,409);
      let text;
      try { text = data.archive.text ?? formatGameRecord(data.archive.record); }
      catch { fail('ARCHIVE_UNAVAILABLE',`Archive ${code} could not be formatted; no partial ZIP was produced`,409); }
      records.push({ code, record: data.archive.record, text });
    }
    records.sort((a,b)=>a.code.localeCompare(b.code));
    return [{ name: 'manifest.json', content: JSON.stringify({ file_type:'DENDARV_ARCHIVE_COLLECTION',
      schema_version:1, downloaded_at:this.now().toISOString(),
      games: records.map(({code,record})=>({code,status:record.status,ended_at:record.ended_at})),
      retention:'Downloading does not delete or expire any stored record.' }, null, 2) },
      ...records.flatMap(({code,record,text})=>[
        {name:`${code}/record.json`,content:JSON.stringify(record,null,2)},
        {name:`${code}/chronicle.txt`,content:text}])];
  }
  async admin(code, action, body = {}) {
    code = codeOf(code);
    if (action === 'inspect') {
      const data = await this.storage.read(code);
      if (!data) fail('ROOM_NOT_FOUND','No online room has that code',404);
      return { code, status:data.room.status, deleted_at:data.room.deleted_at ?? null,
        record: data.room.status === 'DELETED' ? null : gameRecord(data.room), audit: data.audit,
        archive: data.archive, revision: Math.max(data.room.revision ?? 0,data.room.draft_revision ?? 0),
        notifications: {subscribers:Object.keys(data.notifications?.subscriptions??{}).length,
          jobs:Object.values(data.notifications?.jobs??{}).map(({kind,status,attempts,next_attempt,lease_until})=>({kind,status,attempts,next_attempt,lease_until}))},
        archive_failure: this.archiveFailures.get(code) ?? null };
    }
    requestId(body.requestId);
    const result = await this.storage.transact(code, async stored => {
      if (!stored) fail('ROOM_NOT_FOUND','No online room has that code',404);
      if (body.confirmed !== true) fail('CONFIRM_REQUIRED','Explicit confirmation is required',409);
      let next = structuredClone(stored);
      const receipt = `admin:${body.requestId}`;
      const fingerprint = hash([action, body]);
      if (next.receipts[receipt]) {
        if (next.receipts[receipt].fingerprint !== fingerprint) fail('REQUEST_REUSED','Request identity was reused',409);
        if (action === 'recover' && next.room.seats[body.seat]?.recovery_hash !== tokenHash(body.recoveryCode)) fail('RECOVERY_REPLACED','A later recovery code replaced this one; inspect the game again',409);
        return { result: { ok: true } };
      }
      if (next.room.status === 'DELETED') fail('ARCHIVE_DELETED','This game record was deleted',410);
      if (body.expectedRevision !== undefined && body.expectedRevision !== Math.max(next.room.revision ?? 0,next.room.draft_revision ?? 0)) fail('STALE_VIEW','The game changed. Refresh the inspection before acting.',409);
      if (action === 'recover') {
        if (next.room.status === 'CANCELLED' || (next.room.ended_at && this.now().getTime() >= Date.parse(next.room.ended_at) + 30 * 86400000)) fail('ROOM_ACCESS_EXPIRED','This room is no longer open to participants',410);
        if (!next.room.seat_order.includes(body.seat) || !next.room.seats[body.seat]) fail('INVALID_SEAT','No participant occupies this seat');
        secret(body.token); secret(body.recoveryCode);
        next.room.seats[body.seat].token_hash = tokenHash(body.token);
        next.room.seats[body.seat].recovery_hash = tokenHash(body.recoveryCode);
        next.room.revision = Math.max(next.room.revision,next.room.draft_revision) + 1;
        next.room.draft_revision = next.room.revision;
      } else if (action === 'abandon') {
        if (next.room.status !== 'ACTIVE') fail('MATCH_NOT_ACTIVE','Only a started unfinished game can be abandoned',409);
        next.room.status = 'ABANDONED'; next.room.ended_at = this.now().toISOString(); next.room.revision += 1;
        next.archive = { status: 'pending', record: gameRecord(next.room), attempts: 0, next_attempt: 0 };
      } else if (action === 'retry-archive') {
        if (next.archive?.status !== 'pending') fail('ARCHIVE_NOT_PENDING','Only a pending archive can be retried',409);
        next.archive.next_attempt = 0;
      } else if (action === 'delete-archive') {
        if (!['COMPLETE','ABANDONED'].includes(next.room.status) || !next.archive) fail('ARCHIVE_REQUIRED','Only a completed or abandoned game archive can be deleted',409);
        if (body.confirmCode !== code) fail('CONFIRM_REQUIRED','Type the room code to confirm deletion',409);
        // Atomic tombstone retains the operational audit and deletion receipt only.
        // No game history, names, player credentials or push destinations remain.
        next = { room:{schema_version:2,code,status:'DELETED',deleted_at:this.now().toISOString(),seat_order:[],seats:{}},
          receipts:{},archive:null,audit:next.audit };
      } else fail('UNKNOWN_ACTION','Unsupported administrator action',404);
      if (action !== 'delete-archive') syncNotifications(stored.room,next,this.now().getTime());
      next.audit.push({ code, action: action.toUpperCase(), actor: 'ADMIN', seat: action === 'recover' ? body.seat : null, at: this.now().toISOString() });
      next.receipts[receipt] = { fingerprint };
      return { write: next, result: { ok: true } };
    });
    this.cache.delete(code);
    if (action === 'delete-archive') this.archiveFailures.delete(code);
    return result;
  }
  async processArchives() {
    // Durable per-record status; one failure never blocks later games. No paid worker needed.
    const rows = await this.storage.pendingArchives();
    let pending = false;
    for (const row of rows) {
      try {
        await this.storage.transact(row.code, async current => {
          const archive = current?.archive;
          if (archive?.status !== 'pending') return { result: null };
          if (archive.next_attempt > this.now().getTime()) { pending = true; return { result: null }; }
          const next = structuredClone(current);
          try {
            next.archive.text = formatGameRecord(archive.record);
            next.archive.status = 'ready';
            next.archive.completed_at = this.now().toISOString();
          } catch {
            pending = true;
            next.archive.attempts += 1;
            next.archive.next_attempt = this.now().getTime() + Math.min(3600000, 1000 * 2 ** Math.min(next.archive.attempts,12));
          }
          return { write: next, result: null };
        });
        this.archiveFailures.delete(row.code);
      } catch { pending = true; this.archiveFailures.set(row.code, this.now().toISOString()); }
    }
    return pending;
  }
}
