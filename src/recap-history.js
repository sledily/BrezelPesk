import { ACTIVE_SUIT_BY_PHASE, PHASE, SUIT } from './constants.js';
import { makeResourceCards } from './model.js';
import { title } from './format.js';

// Public faces are fixed by card ID. The online hand dictionary deliberately
// omits cards that have since returned to a deck. Never read a deck's order.
const printedResources = { ...makeResourceCards(), ...makeResourceCards(2) };

export function recapCards(state, ids, counters = false) {
  return (ids ?? []).flatMap(id => {
    const card = state.resources_by_id[id] ?? (state.rules.resource_hands_public && printedResources[id]);
    if (!card || card.hidden) return [];
    return [{ card_id:id, suit:card.suit, face_value:card.face_value,
      has_counter:typeof counters === 'boolean' ? counters : counters.has(id) }];
  });
}

const passReasons = {
  BUILD: 'could afford to build a Pawn on a supported square.',
  UPGRADE: 'could afford a legal Upgrade.',
  RECRUIT: 'could afford to recruit a Noble.',
  MOBILIZE: 'had a legal destination and enough Spades to move a Levy.',
  SIEGE: 'had a legal target and enough Spades to attack.',
  VASSALIZE: 'could afford to assign a Noble to a Holding.',
  EXECUTE: 'could afford to execute a Hostage.',
  POKER: 'had a legal Poker Hand but chose not to declare it.',
  RANSOM: 'had enough Diamonds to pay the Ransom but declined.',
};

const paidActions = new Map([
  ['UnitBuilt', PHASE.BUILD], ['UnitUpgraded', PHASE.UPGRADE],
  ['HostageRansomed', PHASE.RANSOM], ['NobleRecruited', PHASE.RECRUIT],
  ['UnitMobilized', PHASE.MOBILIZE], ['CombatResolved', PHASE.SIEGE],
  ['NobleVassalized', PHASE.VASSALIZE], ['HostageExecuted', PHASE.EXECUTE],
]);

// Old saves paired a skip/acknowledgement with an unmarked completion.
export function skippedOpportunity(event, previous) {
  return event.payload.automatic || (
    ['PhaseAutomaticallyPassed','PhaseUnavailableAcknowledged'].includes(previous?.type)
    && previous.payload.player === event.payload.player
  );
}

function voluntaryPass(event, previous, viewer, acted, rules) {
  const {player, automatic} = event.payload;
  if (!player || player === viewer || skippedOpportunity(event,previous)) return null;
  // Do not infer an affordable choice from an ambiguous legacy Finish.
  if (!rules.automatic_passes || automatic !== false) return null;
  const phase = event.type === 'PokerDeclarationsFinished' ? 'POKER'
    : event.type === 'RansomDeclined' ? PHASE.RANSOM : event.payload.phase ?? event.phase;
  // Each Ransom offer is a new decision, even for a previous buyer.
  if (!passReasons[phase] || (phase !== PHASE.RANSOM && acted.has(player + ':' + phase))) return null;
  const who = title(player);
  return { kind:'pass', eventId:event.event_id, sequence:event.sequence, year:event.year,
    phase, actor:player, suit:ACTIVE_SUIT_BY_PHASE[phase], cards:[], duration:4000,
    heading:phase === 'POKER' || phase === PHASE.RANSOM
      ? who + ' declined ' + title(phase) : who + ' passed on ' + title(phase),
    text:who + ' ' + passReasons[phase] };
}

// Read the original timeline from the beginning even if the viewer came
// back mid-season. In particular, a Stockpile row can precede their last
// personal turn, and a tap can precede the start of the current phase.
export function recapHistory(state, viewer, floor, describe) {
  const steps = [], counters = new Set(), balances = new Map(), acted = new Set();
  const stockpile = new Map();
  let incomingYear = null;
  function change(player, suit, delta) {
    const key = player + ':' + suit;
    const before = balances.has(key) ? balances.get(key) : 0;
    const after = before + delta;
    // Incomplete histories must not invent a negative or unknown balance.
    if (before === null || !Number.isSafeInteger(delta) || after < 0) {
      balances.set(key, null);
      return [];
    }
    balances.set(key,after);
    return [{player,suit,before,delta,after}];
  }
  for (const [i,event] of state.event_log.entries()) {
    const {type, payload:p, sequence, year} = event;
    if (!p || (p.hidden && type !== 'NobleRecruited')) continue;
    const visible = sequence > floor;
    let pool = [];
    const paidPhase = paidActions.get(type);
    if (paidPhase) {
      const player = p.buyer ?? p.player ?? p.attacker_snapshot?.unit?.owner ?? event.actor;
      acted.add(player + ':' + paidPhase);
      pool = change(player, ACTIVE_SUIT_BY_PHASE[paidPhase], -p.cost);
      if (type === 'HostageRansomed' && p.proceeds) {
        pool.push(...change(p.captor, SUIT.DIAMONDS, p.proceeds));
      }
    }
    switch (type) {
      case 'ResourceCardsTapped':
        pool = change(p.player, p.suit, p.value);
        break;
      case 'SeasonCleaned':
        for (const player of Object.keys(state.players)) balances.delete(player + ':' + p.suit);
        for (const id of p.returned_card_ids) counters.delete(id);
        continue;
      case 'HarvestCardKept':
        if (p.counter_sources?.length) counters.add(p.kept_card_id);
        else counters.delete(p.kept_card_id);
        break;
      case 'HarvestFailsafeUsed':
        counters.delete(p.card_id);
        break;
      case 'PokerHandDeclared':
        acted.add(p.player + ':POKER');
        for (const id of p.card_ids) counters.add(id);
        break;
      case 'ActorPassed': case 'RansomDeclined': case 'PokerDeclarationsFinished': {
        const pass = visible && voluntaryPass(event,state.event_log[i-1],viewer,acted,state.rules);
        if (pass) steps.push(pass);
        continue;
      }
      case 'ResourceStockpileCommitted': {
        const publicCards = state.rules.resource_hands_public || p.player === viewer;
        const cards = ids => publicCards ? recapCards(state,ids,counters) : ids.map(()=>({hidden:true}));
        stockpile.set(p.player, {player:p.player, year, kept:cards(p.kept_card_ids), discarded:cards(p.discarded_card_ids)});
        for (const id of p.discarded_card_ids) counters.delete(id);
        continue;
      }
      case 'YearStarted':
        incomingYear = p;
        balances.clear();
        acted.clear();
        continue;
      case 'PhaseStarted': {
        if (p.phase !== PHASE.HARVEST || !incomingYear) continue;
        const order = p.actor_order;
        const rows = [...stockpile.values()].filter(row => row.year === year-1 && order.includes(row.player));
        if (visible && rows.length && rows.length === order.length) {
          steps.push({kind:'stockpile', eventId:event.event_id, sequence, year:year-1,
            phase:PHASE.STOCKPILE, heading:'Stockpile & Discard', rows, viewer,
            button:incomingYear.button_holder, order, nextYear:year, hold:true});
        }
        stockpile.clear();
        incomingYear = null;
        continue;
      }
    }
    if (!visible) continue;
    const step = describe(event,state,counters);
    if (step) steps.push(pool.length ? {...step, pool} : step);
  }
  return steps;
}
