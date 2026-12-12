import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Script, createContext } from "node:vm";
import { PHASE, PLAYER, SUIT, V2_RULES } from "../src/constants.js";
import { settleAutomaticPhases, dispatch, newMatch } from "../src/engine.js";
import { forcePhase, giveResource, setUpMatch, addUnit } from "./helpers.js";
import { RoomStore } from '../src/rooms.js';
import { effectiveCardValue } from '../src/rules.js';
import { publishedUndoFixture } from "../test-support/published-undo.js";

// A lightweight DOM host runs the real standalone UI. These are interaction
// and rendered-content checks, not a replacement for a browser layout test.
function loadUI({motion=false}={}) {
  const timers=[];
  const html = readFileSync(new URL("../Dendarv_Play.html", import.meta.url), "utf8");
  const code = html.match(/<script>\s*([\s\S]*?)<\/script>/)[1];
  const elements = new Map();
  const contents = new Map();
  const storage = new Map();
  class Element {
    constructor(id) { this.id = id; this.hidden = false; this.value = ""; this.scrollHeight = 0; this.clientHeight = 0; this.scrollTop = 0; this.listeners = {}; }
    set innerHTML(text) {
      this.htmlWrites=(this.htmlWrites??0)+1;
      contents.set(this.id, text);
      for (const match of text.matchAll(/id="([^"]+)"/g)) if (!elements.has(match[1])) elements.set(match[1], new Element(match[1]));
    }
    get innerHTML() { return contents.get(this.id) ?? ""; }
    addEventListener(type, callback) { this.listeners[type] = callback; }
    setAttribute(name, value) { this[name] = value; }
    focus() { document.activeElement = this; }
    querySelectorAll() { return []; }
    showModal() { this.open = true; }
    close() { this.open = false; this.listeners.close?.(); }
  }
  for (const match of html.matchAll(/id="([^"]+)"/g)) elements.set(match[1], new Element(match[1]));
  for (const id of ["handoff", "online-strip", "online-lobby", "phase-transition", "table-story"]) elements.get(id).hidden = true;
  elements.get("online-create-count").value = "4";
  elements.get("online-create-seat").value = "WHITE";
  const app = new Element("app-shell");
  const document = { querySelector(selector) { return selector === ".app-shell" ? app : elements.get(selector.slice(1)) ?? null; }, querySelectorAll() { return []; }, addEventListener() {}, createElement() { return new Element("new"); } };
  const context = createContext({ document, console, structuredClone, URL, URLSearchParams, Blob,
    localStorage: { getItem(key) { return storage.get(key) ?? null; }, setItem(key, value) { storage.set(key, value); } },
    location: { href: "http://example.invalid/", search: "", protocol: "http:" },
    window: { matchMedia:()=>({matches:!motion,addEventListener(){}}), setTimeout(fn,ms) {const timer={fn,ms,cancelled:false};timers.push(timer);return timer;}, clearTimeout(timer) {if(timer)timer.cancelled=true;}, setInterval() {}, clearInterval() {}, confirm() { return true; } },
    navigator: {}, crypto: { getRandomValues(array) { return array; } },
  });
  const expose = 'globalThis.ui = { recapPresenter, startPersonalRecap, combatPresenter, clearPresentation, applyOnlinePayload, render, renderActiveGames, renderOnlineLobby, renderOnlineChrome, run, selectHarvestCard, cancelResourceSelection, openStockpilePanel, saveStockpilePlan, undoLastAction, hideHandoff, showHandoff, inspectNoble, closeInspection, handleBoardClick, renderHarvestActions, renderVassalizeActions, renderPlayerSummary, getState: () => state, setState: (next) => { state = next; selectedResourceIds = new Set(); render(); }, setViewer: (payload) => { onlinePayload = payload; render(); }, setOnline: (payload) => { onlinePayload = payload; onlineClient = {}; renderOnlineChrome(); } };';
  new Script(code.replace(/\}\)\(\);\s*$/, `${expose}\n})();`)).runInContext(context);
  return { ui: context.ui, elements, app, html, timers };
}

test("local Undo remains in Current Action and rewinds the complete saved history through every handover", async () => {
  const {ui,elements}=loadUI();
  const fixture=publishedUndoFixture(4);
  const saved=JSON.parse(JSON.stringify(fixture.core.get(fixture.host.code).committed_state));
  ui.setState(saved);ui.hideHandoff();
  for(let remaining=saved.command_log.length-1;remaining>=0;remaining--){
    assert.equal(elements.get("current-action-undo").disabled,false);
    await ui.undoLastAction();
    assert.equal(ui.getState().command_log.length,remaining);
    if(!elements.get("handoff").hidden)ui.hideHandoff();
  }
  assert.equal(ui.getState().status,"SETUP");
  assert.equal(elements.get("current-action-undo").disabled,true);
});

test("local Undo can continue after loading a saved position without a session Undo stack", async () => {
  const fixture=publishedUndoFixture(),saved=JSON.parse(JSON.stringify(fixture.core.get(fixture.host.code).committed_state));
  const first=loadUI();first.ui.setState(saved);first.ui.hideHandoff();await first.ui.undoLastAction();
  const loaded=JSON.parse(JSON.stringify(first.ui.getState()));
  const second=loadUI();second.ui.setState(loaded);second.ui.hideHandoff();await second.ui.undoLastAction();
  assert.equal(second.ui.getState().command_log.length,saved.command_log.length-2);
  assert.equal(second.ui.getState().units_by_id["U-W-001"].square,"a1");
});

test("the standalone places Current Action above the corner table and constants below the board", () => {
  const { elements, html } = loadUI();
  const header = html.match(/<header class="topbar">([\s\S]*?)<\/header>/)[1];
  assert.doesNotMatch(header, /id="turn-card"/);
  assert.equal((elements.get("turn-card").innerHTML.match(/class="constant"/g) ?? []).length, 4);
  const positions = ["action-controls", "player-summary", "board", "turn-card", "board-hint", "history"].map((id) => html.indexOf(`id="${id}"`));
  assert.deepEqual(positions, [...positions].sort((a,b) => a - b));
  assert.match(elements.get("action-controls").innerHTML, /BOUDICA|CÆSAR|DAVID|CLEOPATRA/);
  assert.doesNotMatch(elements.get("action-controls").innerHTML, /Rank|rank-pips|physical-rank/);
  assert.equal(elements.has("court-controls"), false);
});

test("Vassal controls render names and cost explanations without generic ranks", () => {
  const { ui, elements } = loadUI();
  const state = setUpMatch("ui-vassal", { automatic_passes: true, harvest_order: "STANDARD_V15" });
  forcePhase(state, PHASE.VASSALIZE);
  const id = "NC-J-C";
  state.decks.NOBLE = state.decks.NOBLE.filter((candidate) => candidate !== id);
  state.players.WHITE.court_noble_ids.push(id);
  Object.assign(state.nobles_by_id[id], { owner: PLAYER.WHITE, location: "WHITE_COURT" });
  ui.setState(state);
  assert.match(elements.get("action-controls").innerHTML, /Vz♧ · COLBERT/);
  assert.doesNotMatch(elements.get("action-controls").innerHTML, /Rank|rank-pips|physical-rank/);
});

test("automatic skips never block the next decision or open an empty recap", async () => {
  const {ui,elements,app}=loadUI();
  const state=forcePhase(setUpMatch("ui-notices",V2_RULES),PHASE.BUILD);
  const card=giveResource(state,PLAYER.WHITE,SUIT.SPADES,9);
  settleAutomaticPhases(state);
  assert.ok(state.automatic_notices.length>2);
  assert.equal(state.phase,PHASE.MOBILIZE);
  ui.setState(state);ui.hideHandoff();
  assert.equal(ui.startPersonalRecap(),false);
  assert.ok(!elements.get('recap-dialog').open);
  assert.equal(app.inert,false);
  assert.equal(await ui.run({type:'TAP_RESOURCES',player:PLAYER.WHITE,card_ids:[card]}),true);
  assert.equal(ui.getState().players.WHITE.seasonal_pools.SPADES,9);
});

test("Court inspection is owner-only, stays face down at rest and clears on handover", () => {
  const { ui, elements } = loadUI();
  const state = forcePhase(setUpMatch('private-court-ui'), PHASE.BUILD);
  const id = 'NC-J-C';
  state.decks.NOBLE = state.decks.NOBLE.filter(n => n !== id);
  state.players.WHITE.court_noble_ids.push(id);
  Object.assign(state.nobles_by_id[id], {owner: PLAYER.WHITE, location: 'WHITE_COURT'});
  ui.setState(state);
  ui.hideHandoff();
  assert.doesNotMatch(elements.get('player-summary').innerHTML, /COLBERT/);
  ui.inspectNoble(id, true);
  assert.equal(elements.get('inspection-dialog').open, true);
  assert.match(elements.get('inspection-content').innerHTML, /COLBERT/);
  assert.match(elements.get('inspection-content').innerHTML, /class="noble-art"/);
  ui.showHandoff(PLAYER.BLACK);
  assert.equal(elements.get('inspection-dialog').open, false);
  assert.equal(elements.get('inspection-content').innerHTML, '');
  ui.inspectNoble(id, true);
  assert.equal(elements.get('inspection-content').innerHTML, '', 'handover blocks inspection');
  ui.hideHandoff();
  ui.setViewer({viewer:{role:'SPECTATOR', seat:null},room:{seats:{}}});
  ui.inspectNoble(id, true);
  assert.equal(elements.get('inspection-content').innerHTML, '', 'spectator cannot inspect even if passed an unfiltered state');
});

test('a fresh private draw shows artwork once, with no thumbnail at rest or replay on redraw', async () => {
  const {ui,elements} = loadUI();
  const state=forcePhase(setUpMatch('court-draw-art',V2_RULES),PHASE.RECRUIT);
  state.players.WHITE.seasonal_pools.DIAMONDS=10;
  ui.setState(state);ui.hideHandoff();
  const expected=state.decks.NOBLE[0];
  assert.equal(await ui.run({type:'RECRUIT_NOBLE',player:PLAYER.WHITE}),true);
  assert.ok(ui.getState().players.WHITE.court_noble_ids.includes(expected));
  assert.match(elements.get('inspection-content').innerHTML,/Noble drawn · Private Court/);
  assert.match(elements.get('inspection-content').innerHTML,/class="noble-art"/);
  assert.doesNotMatch(elements.get('player-summary').innerHTML,/class="noble-art"/);
  ui.closeInspection();ui.render();
  assert.equal(elements.get('inspection-dialog').open,false);
  assert.equal(elements.get('inspection-content').innerHTML,'');
});

test('playing a Vassal shows the full artwork while public tabletop labels remain icons', async () => {
  const {ui,elements} = loadUI();
  const state=forcePhase(setUpMatch('court-play-art',V2_RULES),PHASE.VASSALIZE);
  const id='NC-J-C', unit=addUnit(state,PLAYER.WHITE,'PAWN','b2');
  state.decks.NOBLE=state.decks.NOBLE.filter(n=>n!==id);
  state.players.WHITE.court_noble_ids.push(id);
  Object.assign(state.nobles_by_id[id],{owner:PLAYER.WHITE,location:'WHITE_COURT'});
  state.players.WHITE.seasonal_pools.HEARTS=10;
  ui.setState(state);ui.hideHandoff();
  assert.equal(await ui.run({type:'VASSALIZE_NOBLE',player:PLAYER.WHITE,noble_id:id,unit_id:unit}),true);
  assert.match(elements.get('inspection-content').innerHTML,/Noble played/);
  assert.match(elements.get('inspection-content').innerHTML,/class="noble-art"/);
  assert.doesNotMatch(elements.get('board').innerHTML,/class="noble-art"/);
  assert.doesNotMatch(elements.get('player-summary').innerHTML,/class="noble-art"/);
  ui.closeInspection();ui.render();
  assert.equal(elements.get('inspection-dialog').open,false);
});

test('a played Sovereign remains visible until dismissed before the next local handover', async () => {
  const {ui,elements} = loadUI();
  ui.setState(newMatch({seed:'sovereign-art-handover',playerCount:2,rules:V2_RULES}));
  ui.hideHandoff();
  assert.equal(await ui.run({type:'CHOOSE_SOVEREIGN',player:PLAYER.BLACK,noble_id:'NC-K-S'}),true);
  assert.equal(elements.get('inspection-dialog').open,true);
  assert.match(elements.get('inspection-content').innerHTML,/Noble played/);
  assert.match(elements.get('inspection-content').innerHTML,/class="noble-art"/);
  assert.equal(elements.get('handoff').hidden,true,'the reveal is not immediately covered');
  const saved=JSON.stringify(ui.getState());
  assert.equal(await ui.run({type:'CHOOSE_SOVEREIGN',player:PLAYER.WHITE,noble_id:'NC-K-H'}),false);
  assert.equal(JSON.stringify(ui.getState()),saved,'incoming player must acknowledge the handover');
  ui.closeInspection();
  assert.equal(elements.get('inspection-content').innerHTML,'');
  assert.equal(elements.get('handoff').hidden,false);
  assert.equal(elements.get('handoff-title').textContent,'White to act');
});

test('the Year arrival waits for Court artwork and appears when the same actor returns to Harvest', async () => {
  const {ui,elements,timers}=loadUI();
  ui.setState(newMatch({seed:'phase-after-art',playerCount:2,rules:V2_RULES}));ui.hideHandoff();
  await ui.run({type:'CHOOSE_SOVEREIGN',player:PLAYER.BLACK,noble_id:'NC-K-C'});ui.closeInspection();ui.hideHandoff();
  await ui.run({type:'CHOOSE_SOVEREIGN',player:PLAYER.WHITE,noble_id:'NC-K-S'});
  for(const t of timers.filter(t=>t.ms===0&&!t.cancelled)){t.cancelled=true;t.fn();}
  assert.equal(elements.get('phase-transition').hidden,true,'the artwork stays in front of the cue');
  const saved=JSON.stringify(ui.getState());ui.closeInspection();
  for(const t of timers.filter(t=>t.ms===0&&!t.cancelled)){t.cancelled=true;t.fn();}
  assert.equal(elements.get('phase-transition').hidden,false);
  assert.match(elements.get('phase-transition').innerHTML,/Year 1 begins/);
  assert.match(elements.get('phase-transition').innerHTML,/Harvest/);
  assert.equal(JSON.stringify(ui.getState()),saved);
});

test("an unfunded Build preview survives tapping, and only Commit changes the board", async () => {
  const { ui, elements } = loadUI();
  const state = forcePhase(setUpMatch('preview-build'), PHASE.BUILD);
  const card = giveResource(state, PLAYER.WHITE, SUIT.CLOVERS, 8);
  ui.setState(state);
  ui.hideHandoff();
  ui.handleBoardClick('b2');
  assert.match(elements.get('action-controls').innerHTML, /Build a Pawn at b2/);
  assert.match(elements.get('action-controls').innerHTML, /id="commit-board-action"[^>]*disabled/);
  assert.equal(Object.values(ui.getState().units_by_id).some(u => u.square === 'b2'), false);
  await ui.run({type:'TAP_RESOURCES',player:PLAYER.WHITE,card_ids:[card]});
  assert.doesNotMatch(elements.get('action-controls').innerHTML, /id="commit-board-action"[^>]*disabled/);
  await elements.get('commit-board-action').onclick();
  assert.equal(Object.values(ui.getState().units_by_id).some(u => u.square === 'b2'), true);
  assert.equal(ui.getState().players.WHITE.seasonal_pools.CLOVERS, 6);
});

test("a cancelled movement preview leaves state intact", () => {
  const { ui, elements } = loadUI();
  const state = forcePhase(setUpMatch('cancel-move'), PHASE.MOBILIZE);
  state.players.WHITE.seasonal_pools.SPADES = 8;
  ui.setState(state);
  ui.hideHandoff();
  ui.handleBoardClick('a1');
  ui.handleBoardClick('c2');
  assert.match(elements.get('action-controls').innerHTML, /Move to c2/);
  assert.equal(ui.getState().units_by_id['U-W-001'].square, 'a1');
  elements.get('cancel-board-action').onclick();
  assert.doesNotMatch(elements.get('action-controls').innerHTML, /Commit action/);
  assert.equal(ui.getState().units_by_id['U-W-001'].square, 'a1');
  assert.equal(ui.getState().players.WHITE.seasonal_pools.SPADES, 8);
});


test("Harvest selection can be cancelled without redrawing, and full Undo can rewind the draw", async () => {
  const { ui, elements } = loadUI();
  let state = setUpMatch('ui-resource-cancel', V2_RULES);
  const beforeDraw = JSON.stringify(state);
  state = dispatch(state, {type:'DRAW_HARVEST', player:PLAYER.WHITE, unit_id:'U-W-001', deck:'BLACK'}).state;
  ui.setState(state);
  ui.hideHandoff();
  const before = JSON.stringify(ui.getState());
  ui.selectHarvestCard(state.harvest.offer_ids[0], {detail:1});
  assert.equal(elements.get('keep-harvest-selection').disabled, false);
  ui.cancelResourceSelection();
  assert.match(elements.get('harvest-table').innerHTML, /id="keep-harvest-selection"[^>]*disabled/);
  assert.equal(JSON.stringify(ui.getState()), before);
  await ui.undoLastAction();
  assert.equal(JSON.stringify(ui.getState()), beforeDraw);
});

test("a local Stockpile plan closes at handover and does not reveal the incoming player's instructions", async () => {
  const { ui, elements } = loadUI();
  const state = forcePhase(setUpMatch('ui-plan-handover', V2_RULES), PHASE.BUILD);
  giveResource(state, PLAYER.WHITE, SUIT.CLOVERS, 8);
  ui.setState(state);
  ui.hideHandoff();
  ui.openStockpilePanel();
  assert.match(elements.get('player-summary').innerHTML, /Private Stockpile instructions/);
  await ui.saveStockpilePlan();
  assert.equal(ui.getState().players.WHITE.stockpile_instructions.manual_plan.card_ids.length, 0);
  ui.showHandoff(PLAYER.BLACK);
  assert.doesNotMatch(elements.get('player-summary').innerHTML, /Private Stockpile instructions|Saved exact plan/);
});


test('Active Games escapes names, separates terminal records and distinguishes missing control from a missing game', () => {
  const {ui,elements}=loadUI();
  ui.renderActiveGames([
    {code:'ABC234',name:'<img src=x onerror=alert(1)>',status:'ACTIVE',year:4,phase:'SIEGE',players:[{seat:'WHITE',name:'<script>bad</script>'}],needs_recovery:true},
    {code:'DEF567',name:'Finished table',status:'COMPLETE',year:8,phase:'SIEGE',players:[]}
  ]);
  const html=elements.get('active-games-list').innerHTML;
  assert.doesNotMatch(html,/<img|<script>/);
  assert.match(html,/&lt;img/);
  assert.match(html,/Recover seat/);
  assert.match(html,/Open public view/);
  assert.match(html,/Finished games · read-only access/);
  assert.match(html,/View record/);
});

 test('lobby UI hides Random colours and exposes only role-appropriate controls',()=>{
  const {ui,elements}=loadUI();
  const host={participant_id:'host',name:'Host',is_host:true};
  const guest={participant_id:'guest',name:'Guest',is_host:false};
  const room={code:'ABC234',name:'Test room',status:'LOBBY',player_count:2,seating_mode:'RANDOM',participants:[host],seats:{},host_seat:null};
  ui.setViewer({room,viewer:{role:'PLAYER',is_host:true,can_start:false}});
  ui.renderOnlineLobby();
  assert.equal(elements.get('start-online-match').hidden,true);
  assert.equal(elements.get('lobby-cancel-room').hidden,false);
  assert.equal(elements.get('lobby-leave-seat').hidden,true);
  assert.doesNotMatch(elements.get('online-seat-list').innerHTML,/WHITE|BLACK|data-seat-for/);
  room.seating_mode='HOST';room.host_seat='WHITE';room.seats={WHITE:host,BLACK:guest};room.participants.push(guest);
  ui.setViewer({room,viewer:{role:'PLAYER',is_host:true,can_start:true}});ui.renderOnlineLobby();
  assert.equal(elements.get('start-online-match').hidden,false);
  assert.match(elements.get('online-seat-list').innerHTML,/data-assign-participant="guest"/);
  assert.doesNotMatch(elements.get('online-seat-list').innerHTML,/data-remove-participant="host"/);
  ui.setViewer({room,viewer:{role:'PLAYER',is_host:false,can_start:false}});ui.renderOnlineLobby();
  assert.equal(elements.get('lobby-leave-seat').hidden,false);
  assert.equal(elements.get('lobby-cancel-room').hidden,true);
 });

test('resignation UI shows public votes, distinguishes missing votes, and makes terminal play read-only',()=>{
 const {ui,elements}=loadUI();
 const state=setUpMatch('ballot-ui');
 state.pending_resignation={player:'RED',survivors:['WHITE','GREEN','BLACK'],votes:{WHITE:'NONE',BLACK:'WHITE'},deadline:'2026-10-09T06:00:00.000Z'};
 const room={code:'ABC234',status:'ACTIVE',seats:{WHITE:{name:'Host'},BLACK:{name:'Guest'}}};
 const viewer={role:'PLAYER',seat:'WHITE',is_host:true,is_your_turn:false};
 ui.setViewer({room,viewer});ui.setState(state);
 assert.match(elements.get('action-controls').innerHTML,/White: No spoils/);
 assert.match(elements.get('action-controls').innerHTML,/Green: Not yet voted/);
 assert.match(elements.get('action-controls').innerHTML,/data-resignation-vote="NONE"/);
 ui.setViewer({room,viewer:{role:'SPECTATOR'}});
 assert.doesNotMatch(elements.get('action-controls').innerHTML,/data-resignation-vote/);
 room.status='ABANDONED';
 ui.setViewer({room,viewer});
 assert.match(elements.get('action-controls').innerHTML,/without a winner/);
 assert.doesNotMatch(elements.get('action-controls').innerHTML,/data-resignation-vote|Pass and publish/);
 const terminal_record={status:'ABANDONED',ended_at:'2026-10-08T06:00:00.000Z',state};
 ui.setOnline({room,viewer,terminal_record});
 assert.equal(elements.get('terminal-record').hidden,false);
 assert.match(elements.get('terminal-record-json').textContent,/pending_resignation/);
 ui.setOnline({room,viewer:{role:'SPECTATOR'},terminal_record:null});
 assert.equal(elements.get('terminal-record').hidden,true);
});


test('combat UI preserves the saved pre-impact combatants, permits skipping and leaves the saved outcome unchanged',async()=>{
  const {ui,elements}=loadUI({motion:true});ui.hideHandoff();
  let before;
  for(let n=0;n<100;n++) {
    const s=forcePhase(setUpMatch('motion-'+n),PHASE.SIEGE);s.players.WHITE.seasonal_pools.SPADES=20;
    s.units_by_id['U-W-001'].square='d4';s.units_by_id['U-B-001'].square='e5';
    const out=dispatch(s,{type:'LAY_SIEGE',player:'WHITE',attacker_id:'U-W-001',defender_id:'U-B-001'});
    if(out.state.winner==='WHITE'){before=s;break;}
  }
  assert.ok(before);ui.setState(before);
  assert.equal(await ui.run({type:'LAY_SIEGE',player:'WHITE',attacker_id:'U-W-001',defender_id:'U-B-001'}),true);
  const saved=JSON.stringify(ui.getState());
  assert.equal(ui.combatPresenter.busy,true);assert.equal(elements.get('action-controls').inert,true);
  assert.match(elements.get('board').innerHTML,/e5, Black-controlled Black King/,'pre-impact snapshot stays on the presentation board');
  assert.equal(await ui.run({type:'PASS_PHASE',player:'WHITE'}),false);
  elements.get('skip-combat').listeners.click();
  assert.equal(ui.combatPresenter.busy,false);assert.equal(elements.get('action-controls').inert,false);
  assert.match(elements.get('combat-presentation').innerHTML,/White wins/);
  assert.match(elements.get('current-action-summary').textContent,/White wins · Review the board/);
  assert.doesNotMatch(elements.get('board').innerHTML,/e5, Black-controlled Black King/);
  assert.equal(JSON.stringify(ui.getState()),saved,'skip does not redraw, advance or change the game');
  ui.clearPresentation();assert.equal(elements.get('combat-presentation').innerHTML,'');
});

test('reduced-motion combat displays the final comparison immediately and reconnect restores it without a replay',async()=>{
  const {ui,elements}=loadUI();ui.hideHandoff();
  const s=forcePhase(setUpMatch('motion-0'),PHASE.SIEGE);s.players.WHITE.seasonal_pools.SPADES=20;
  s.units_by_id['U-W-001'].square='d4';s.units_by_id['U-B-001'].square='e5';ui.setState(s);
  await ui.run({type:'LAY_SIEGE',player:'WHITE',attacker_id:'U-W-001',defender_id:'U-B-001'});
  assert.equal(ui.combatPresenter.busy,false);assert.equal(elements.get('action-controls').inert,false);
  assert.match(elements.get('combat-presentation').className,/resolved/);
  ui.clearPresentation();ui.render();
  assert.equal(ui.combatPresenter.busy,false);assert.match(elements.get('combat-presentation').className,/resolved/);
});

test('the final affordable ordinary action makes Finish prominent while keeping Undo',async()=>{
  const {ui,elements}=loadUI();ui.hideHandoff();
  const s=forcePhase(setUpMatch('last-build',V2_RULES),PHASE.BUILD);
  s.players.WHITE.seasonal_pools.CLOVERS=2;s.automatic_notices=[];ui.setState(s);
  assert.equal(await ui.run({type:'BUILD_UNIT',player:'WHITE',square:'b1'}),true);
  assert.match(elements.get('action-controls').innerHTML,/id="pass-phase" class="button primary pass-ready full"/);
  assert.match(elements.get('action-controls').innerHTML,/>Finish Build<\/button>/);
  assert.equal(elements.get('undo-action').disabled,false);
  assert.equal(ui.getState().current_actor,'WHITE');
});

test('an older pending special Harvest offer on a corner shows normal deck choices', () => {
  const {ui, elements} = loadUI();
  const state = setUpMatch('old-corner-harvest-ui', V2_RULES);
  state.units_by_id['U-W-001'].square = 'h1';
  state.harvest.failsafe_pending = true;
  ui.setState(state);
  assert.doesNotMatch(elements.get('action-controls').innerHTML, /use-failsafe|Forgo normal Harvest/);
  assert.equal(elements.get('harvest-table').hidden, false);
  assert.match(elements.get('harvest-table').innerHTML, /data-deck="BLACK"/);
  assert.match(elements.get('harvest-table').innerHTML, /data-deck="RED"/);
});


test('shared-device Quarter handover follows combat presentation and cannot change the saved battle',async()=>{
  const {ui,elements}=loadUI({motion:true});ui.hideHandoff();let before,pawn;
  for(let n=0;n<100;n++) {
    const s=forcePhase(setUpMatch('quarter-motion-'+n),PHASE.SIEGE);s.players.WHITE.seasonal_pools.SPADES=20;
    s.units_by_id['U-B-001'].square='e5';const id=addUnit(s,'WHITE','PAWN','d4',{vassalId:'NC-J-D'});
    const out=dispatch(s,{type:'LAY_SIEGE',player:'WHITE',attacker_id:id,defender_id:'U-B-001'});
    if(out.state.pending_combat?.victor==='BLACK'){before=s;pawn=id;break;}
  }
  assert.ok(before);ui.setState(before);
  assert.equal(await ui.run({type:'LAY_SIEGE',player:'WHITE',attacker_id:pawn,defender_id:'U-B-001'}),true);
  const saved=JSON.stringify(ui.getState());assert.equal(elements.get('handoff').hidden,true);
  assert.equal(ui.getState().pending_combat.victor,'BLACK');
  ui.combatPresenter.skip();assert.equal(elements.get('handoff').hidden,false);
  assert.equal(elements.get('handoff-title').textContent,'Black to act');assert.equal(JSON.stringify(ui.getState()),saved);
  assert.match(elements.get('current-action-summary').textContent,/Black · Choose Quarter/);
  assert.equal(await ui.run({type:'CHOOSE_QUARTER',player:'BLACK',quarter:true}),false,'Ready is still required for private handover');
  ui.hideHandoff();
  assert.equal(ui.recapPresenter.busy,true);
  ui.recapPresenter.finish();
  assert.match(elements.get('combat-presentation').innerHTML,/must choose Quarter/);
  assert.equal(JSON.stringify(ui.getState()),saved);
  assert.equal(await ui.run({type:'CHOOSE_QUARTER',player:'BLACK',quarter:true}),true);
  assert.equal(ui.getState().pending_combat,null);assert.equal(ui.getState().players.BLACK.dungeon_noble_id,'NC-J-D');
  assert.match(elements.get('combat-presentation').innerHTML,/Noble is in the victor’s Dungeon/);
  ui.hideHandoff();
  assert.deepEqual(Array.from(ui.recapPresenter.steps,s=>s.heading),['Black granted Quarter']);
  ui.recapPresenter.finish();
  assert.match(elements.get('combat-presentation').innerHTML,/Noble is in the victor’s Dungeon/);
});

test('a reconnect opens a personal recap and rejects gameplay until playback is finished or skipped',async()=>{
  const {ui,elements}=loadUI();const state=forcePhase(setUpMatch('recap-ui',V2_RULES),PHASE.MOBILIZE,PLAYER.BLACK);
  ui.setState(state);ui.hideHandoff();
  assert.equal(ui.startPersonalRecap(),true);assert.equal(elements.get('recap-dialog').open,true);
  const before=JSON.stringify(ui.getState());assert.equal(await ui.run({type:'PASS_PHASE',player:state.current_actor}),false);
  assert.equal(JSON.stringify(ui.getState()),before);ui.recapPresenter.finish();assert.equal(elements.get('recap-dialog').open,false);
});

test('pausing and resuming a recap preserves its existing illustration and animation frame',()=>{
  const {ui,elements}=loadUI({motion:true});ui.setState(forcePhase(setUpMatch('recap-pausing',V2_RULES),PHASE.MOBILIZE,PLAYER.BLACK));ui.hideHandoff();
  assert.equal(ui.startPersonalRecap(),true);const writes=elements.get('recap-step').htmlWrites;
  ui.recapPresenter.pause();assert.equal(elements.get('recap-step').htmlWrites,writes);
  assert.match(elements.get('recap-step').className,/paused/);
  ui.recapPresenter.resume();assert.equal(elements.get('recap-step').htmlWrites,writes);
  assert.doesNotMatch(elements.get('recap-step').className,/paused/);ui.recapPresenter.finish();
});

test('reconnecting again with an unchanged published revision still offers the complete recap',()=>{
  const {ui,elements}=loadUI();const state=forcePhase(setUpMatch('recap-repeat-ui',V2_RULES),PHASE.MOBILIZE);ui.hideHandoff();
  const payload={game:state,room:{code:'ABC234',status:'ACTIVE',revision:1,seats:{}},viewer:{role:'PLAYER',seat:'BLACK',private_revision:1,can_undo:false}};
  ui.applyOnlinePayload(payload,{force:true,reconnect:true});assert.equal(elements.get('recap-dialog').open,true);const originalCount=ui.recapPresenter.steps.length;
  ui.recapPresenter.finish();ui.applyOnlinePayload(payload,{reconnect:true});assert.equal(elements.get('recap-dialog').open,true);assert.equal(ui.recapPresenter.steps.length,originalCount);ui.recapPresenter.finish();
});

test('shared-device Stockpile stays private until Ready and opens only once on arrival at Harvest',async()=>{
  const {ui,elements}=loadUI({motion:true});
  const state=forcePhase(setUpMatch('recap-handoff',V2_RULES),PHASE.STOCKPILE,PLAYER.BLACK);
  const card=giveResource(state,PLAYER.BLACK,SUIT.HEARTS,7);
  const dialog=elements.get('recap-dialog');
  ui.setState(state);ui.hideHandoff();
  assert.ok(await ui.run({type:'CHOOSE_STOCKPILE',player:'BLACK',card_ids:[card]}));
  ui.hideHandoff();
  assert.ok(!dialog.open);
  assert.ok(await ui.run({type:'CHOOSE_STOCKPILE',player:'WHITE',card_ids:[]}));
  assert.equal(elements.get('handoff').hidden,false);
  assert.ok(!dialog.open);
  ui.hideHandoff();
  assert.equal(dialog.open,true);
  assert.match(elements.get('recap-step').innerHTML,/Stockpile &amp; Discard/);
  assert.equal(elements.get('recap-order').textContent,'Button: You · You → White');
  assert.equal(elements.get('recap-next').textContent,'Go to Year 2 Harvest');
  assert.equal(elements.get('recap-pause').hidden,true);
  assert.equal(elements.get('recap-skip').hidden,true);
  const before=JSON.stringify(ui.getState());
  elements.get('recap-next').listeners.click();
  ui.render();
  assert.equal(dialog.open,false);
  assert.equal(JSON.stringify(ui.getState()),before);
  assert.equal(ui.getState().phase,PHASE.HARVEST);
});

// A real four-seat game. Each King harvests enough Spades to move, so all
// four seats receive an ordinary handover without an intervening pass.
function fourSeatTurns() {
  const code='ABC234', core=new RoomStore({codeFactory:()=>code});
  const players={WHITE:core.create({playerCount:4,playerName:'White',seat:'WHITE',seed:'recap-3'})};
  for(const seat of ['GREEN','BLACK','RED'])players[seat]=core.join(code,{seat,playerName:seat});
  core.start(code,players.WHITE.token);
  const state=()=>core.get(code).committed_state;
  const view=seat=>core.view(code,players[seat].token);
  const play=(seat,action)=>core.command(code,players[seat].token,action);
  const finish=seat=>core.pass(code,players[seat].token);
  const order=['WHITE','RED','BLACK','GREEN'];
  const destinations={WHITE:'c3',RED:'c6',BLACK:'f6',GREEN:'f3'};
  while(state().status==='SETUP')play(state().current_actor,{type:'CHOOSE_SOVEREIGN',noble_id:state().sovereign_pool_ids[0]});
  const turns=[];
  for(const seat of order){
    const game=state();
    const draw={type:'DRAW_HARVEST',unit_id:game.harvest.remaining_unit_ids[0],deck:'BLACK'};
    const offer=play(seat,draw).game;
    const card=offer.harvest.offer_ids.find(id=>offer.resources_by_id[id].suit===SUIT.SPADES && effectiveCardValue(offer.resources_by_id[id])>=4);
    const keep={type:'KEEP_HARVEST_CARD',card_id:card};
    const before=view('WHITE');
    play(seat,keep);
    if(seat==='GREEN')turns.push({seat:'WHITE',before,after:view('WHITE'),game,actions:[draw,keep]});
  }
  for(const [index,actor] of order.slice(0,3).entries()){
    const seat=order[index+1],game=state(),before=view(seat);
    const tap={type:'TAP_RESOURCES',card_ids:game.players[actor].resource_hand_ids};
    const move={type:'MOBILIZE_UNIT',unit_id:game.players[actor].unit_ids[0],destination:destinations[actor]};
    play(actor,tap);play(actor,move);finish(actor);
    turns.push({seat,before,after:view(seat),game,actions:[tap,move,{type:'PASS_PHASE'}]});
  }
  return turns;
}

test('connected players get only new steps on ordinary handovers in every seat; manual replay stays complete',()=>{
  for(const {seat,before,after} of fourSeatTurns()){
    const {ui,elements}=loadUI();ui.hideHandoff();
    assert.equal(before.viewer.is_your_turn,false);assert.equal(after.viewer.is_your_turn,true);
    ui.applyOnlinePayload(before);
    assert.equal(ui.recapPresenter.steps.length,4,seat);
    ui.recapPresenter.finish();
    ui.applyOnlinePayload(after);
    assert.equal(elements.get('recap-dialog').open,true,seat);
    const kinds=Array.from(ui.recapPresenter.steps,s=>s.kind);
    assert.deepEqual(kinds,seat==='WHITE'?['draw','harvest']:['payment','move'],seat);
    ui.applyOnlinePayload(after,{force:true});
    assert.equal(ui.recapPresenter.steps.length,2);
    ui.recapPresenter.finish();ui.applyOnlinePayload(after,{force:true});
    assert.equal(elements.get('recap-dialog').open,false,seat);
    assert.ok(ui.startPersonalRecap());
    assert.equal(ui.recapPresenter.steps.length,6,seat);
  }
});

test('receiving control during playback appends the new actions once without restarting',()=>{
  const {ui}=loadUI();ui.hideHandoff();
  const {before,after}=fourSeatTurns().at(-1);
  ui.applyOnlinePayload(before);ui.recapPresenter.next();
  ui.applyOnlinePayload(after);ui.applyOnlinePayload(after,{force:true});
  assert.equal(ui.recapPresenter.index,1);
  assert.equal(new Set(ui.recapPresenter.steps.map(s=>s.eventId)).size,6);
  assert.equal(ui.recapPresenter.steps.length,6);
  ui.recapPresenter.finish();
});

test('one shared device waits for Ready and keeps all four personal histories independent',async()=>{
  const {ui,elements}=loadUI();
  const turns=fourSeatTurns();
  ui.setState(turns[0].game);ui.hideHandoff();
  for(const {seat,actions} of turns){
    for(const action of actions)assert.ok(await ui.run({...action,player:ui.getState().current_actor}));
    assert.equal(ui.getState().current_actor,seat);
    assert.equal(elements.get('handoff').hidden,false);
    assert.ok(!elements.get('recap-dialog').open);
    ui.hideHandoff();
    assert.equal(elements.get('recap-dialog').open,true,seat);
    const automatic=Array.from(ui.recapPresenter.steps,s=>s.eventId);
    assert.equal(automatic.length,6,seat);
    ui.recapPresenter.finish();ui.render();
    assert.equal(elements.get('recap-dialog').open,false);
    assert.ok(ui.startPersonalRecap());
    assert.deepEqual(Array.from(ui.recapPresenter.steps,s=>s.eventId),automatic);
    ui.recapPresenter.finish();
  }
});

test('a live opponent pass opens once and an unchanged poll does not reopen it',()=>{
  const {ui,elements}=loadUI();ui.hideHandoff();
  const game=forcePhase(setUpMatch('recap-live',V2_RULES),PHASE.SIEGE,PLAYER.BLACK);
  game.units_by_id['U-W-001'].square='g7';
  giveResource(game,PLAYER.BLACK,SUIT.SPADES,8);
  const payload={game,room:{code:'ABC234',status:'ACTIVE',revision:1,seats:{}},viewer:{role:'PLAYER',seat:'WHITE',private_revision:1,can_undo:false}};
  ui.applyOnlinePayload(payload,{force:true});
  assert.ok(!elements.get('recap-dialog').open);
  const result=dispatch(game,{type:'PASS_PHASE',player:'BLACK'});
  assert.equal(result.ok,true);
  const updated={...payload,game:result.state,room:{...payload.room,revision:2}};
  ui.applyOnlinePayload(updated);
  assert.equal(elements.get('recap-dialog').open,true);
  assert.match(elements.get('recap-step').innerHTML,/Black passed on Siege/);
  assert.equal(ui.recapPresenter.steps.length,1);
  ui.recapPresenter.finish();ui.applyOnlinePayload(updated,{force:true});
  assert.equal(elements.get('recap-dialog').open,false);
  ui.applyOnlinePayload(updated,{reconnect:true});
  assert.equal(elements.get('recap-dialog').open,true);
  ui.recapPresenter.finish();
});
