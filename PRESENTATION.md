# State-driven presentation

This increment implements the timing and mechanics of D81–D84 from the decision log, while preserving the Tabletop composition. It adds a local combat presentation and short visual cues to saved changes. Exact visual parity with the approved studies is not claimed without an actual browser review.

## Combat

The two player-coloured dice groups use the **already saved** CombatResolved rolls, highest dice, General bonuses and totals. Presentation never consumes RNG, rerolls a battle, changes a casualty, advances a turn or creates a gameplay acknowledgement. Public combatant snapshots now accompany the event so their original pieces, positions and assigned Nobles remain available after casualty cleanup or reconnect. These snapshots contain no unrevealed Court or recovery data.

The approved sequence is:

| Start | Beat |
| ---: | --- |
| 0.0 s | Combatants and Siege cost |
| 1.0 s | Simultaneous visible tumbling |
| 3.8 s | Settled raw dice |
| 5.4 s | Highest-die emphasis |
| 6.8 s | General rank and retained-die total reveal |
| 8.2 s | Result impact and winner/King-fall announcement |
| 8.7 s | Result hold |
| 11.1 s | Ordinary combat comparison retained beside the next decision |
| 11.9 s | King-defeat comparison after the longer fall/result interval |

The presentation board retains the recorded combatants before impact and returns to the current authoritative position at impact. The underlying game has already resolved; file exports and the service always use that authoritative state. Quarter, Conquest and final victory use their existing engine transitions. Final victory has no fabricated spoils or Conquest choice. A compact comparison stays available during the required consequence and can be dismissed with Return to board.

Show result now bypasses only the local sequence. During it, local gameplay controls are inert and command handlers reject additional local submissions. It never delays another device's server-side play. On a shared device, a required actor handover follows the local presentation and still clears private inspections through the existing handover screen. A background tab finishes its presentation immediately.

`prefers-reduced-motion: reduce` displays the final comparison immediately, with no tumbling, pulsing, shaking, falling motion or artificial eleven-second wait. Changing that preference during a sequence finishes it. Skipping from the keyboard returns focus to the action area. Sound is not added; its production defaults remain undecided.

## Publication and catch-up

Each tracker reads only the currently supplied state projection. A player's private Siege appears for that player when saved; opponents/spectators receive it only at the agreed publication boundary. Repeated polls and retries do not replay the same outcome. Undo event-sequence reuse cannot suppress a new battle. Room/seat/role changes clear the previous presentation context.

Fresh local setup does not replay an old game history. The reconnect recap below supersedes the earlier baseline-suppression policy for returning participants and includes every intervening battle. If Quarter, Conquest or a King-defeat ending is already current, its latest saved comparison remains available after the recap. Legacy combat events without combatant snapshots use the available Unit/public Noble data; an original position or already removed General may be unavailable. During ordinary live play, a batch publication containing several battles presents the latest battle and labels that batch; all outcomes remain in the Chronicle and the personal recap.

## Routine cues and Current Action

Saved changes to visible Units and hand cards travel from their previous visible positions over 650 ms. Newly offered Harvest cards are dealt with a staggered 420 ms reveal. A newly earned Counter is placed after the card arrives; tapping rotates the physical card and the teaching caption explains the recorded pool value. Selection, unmodified polls and ordinary rerenders do not replay reveal/Counter effects. Reduced motion suppresses these effects and smooth Stockpile scrolling.

Pass becomes prominent after an ordinary action when no legal affordable continuation remains; eligible Undo is retained until Pass. The Current Action line states Quarter, Conquest, resignation negotiation and terminal review directly. This introduces no new confirmations or rules.

## Verification and remaining visual work

The automated checks include authoritative arithmetic, recorded combatants after casualty cleanup, pending/terminal reconnect without replay, exact approved timer boundaries, skip/cancellation/reduced-motion paths, publication of private Siege only at Pass, duplicate polling, Undo sequence reuse, routine deltas, pre-impact board rendering, immutable saved outcomes and prominent Pass with Undo.

The complete standalone and server regression suite contains 199 tests and also runs against native PostgreSQL 17 in CI. A separate Chromium job now exercises the actual interface and generated bundle, retains screenshots, and checks rendered motion, recorded arithmetic, reconnect controls, phase arrival, native reduced-motion emulation and phone landscape bounds. Manual contrast/focus review, physical-device motion preferences, visual comparison to the approved studies and fuller casualty/Conquest choreography remain refinement work. No live deployment is performed here.
## Court illustrations

The twelve user-supplied illustrations are mapped by Noble rank and suit in
`src/court-art.js`. The assets use the original uploaded JPEG bytes (the upload filenames ended
in `.png`), with no recompression, cropping, or pixel changes at 1024 × 1536. Ordinary Noble labels remain Rank and Suit icons, without
thumbnails. A freshly drawn private Noble, a freshly played public Noble, or
an explicit inspection shows the complete double-ended card without cropping
or added lettering. Ordinary polls and rerenders do not reopen old draws/plays; the explicit returning-player recap includes the appropriate historical events. Court cards remain face-down,
including the owner's own Court,
until privately inspected. The standalone build embeds all twelve assets for
offline use, increasing the file to about 13 MiB. The hosted build loads the
separate images only where rendered. These artwork files do not enter game
saves, storage reservations, or archives.

In shared-device play, a played Sovereign's artwork remains open until dismissed;
the next player's Ready handover then covers the private view as usual.


## Returning to the table

A returning online participant automatically receives a chronological animated recap of the published actions since their last completed personal opportunity. The anchor is derived from the authenticated projection's saved event log, so refresh, seat recovery and another device do not require a browser-local read cursor. Manual Pass, completed personal Harvest/Poker, setup choice, manual Stockpile and Ransom decisions are recognised; automatically skipped opportunities and queued Stockpile resolution do not erase missed history. New event metadata distinguishes automatic and deliberate completion, with conservative handling for older records.

The recap shows actions and outcomes. Automatic skips, empty phases, seasonal housekeeping, and Finish after acting create no steps. An opponent declining a legal opportunity gets one illustrated explanation, including eligible Poker and affordable Ransom. Tapping alone is funding, not a substantive move. An ambiguous legacy Finish is never described as a deliberate pass.

The lower-right corner shows the acting player's seasonal balance on taps and payments. A move shows the old balance during travel, then the arithmetic and new balance. The timeline includes earlier funding before the viewer's boundary, Counter awards, seasonal resets and Ransom proceeds. Discarded public cards can be illustrated from their printed faces without consulting deck order. No balance or recap state is saved.

Stockpile & Discard appears once when all surviving players have committed, immediately before the next Harvest. The outgoing order lists kept and discarded cards, including empty selections, followed by the incoming Button and turn order. The summary waits for explicit navigation, including during live play. It never shows private instructions.

Battle playback uses the saved combatant snapshots, dice and arithmetic. A later unrelated terminal result cannot make an earlier battle appear to end the game. Additional published events append once during playback. The board behind the recap stays at the current authoritative position; individual action cards illustrate the historical changes and name their coordinates.

The player can pause, go back, advance, or skip to the current board. Pause retains the existing illustrated frame; manually entering a new step while paused shows its complete result. Explanation length sets a readable pace for ordinary steps, while Combat keeps the approved timing. Playback never dispatches a command, consumes RNG, writes a game save or acknowledges a gameplay opportunity. Current gameplay is locally guarded while the recap is open; other devices are unaffected. Reduced motion presents every explanation statically without an automatic wait. Backgrounding pauses rather than discarding the queue. Reconnecting with an unchanged revision still offers the recap. Spectators have no private participant recap. Hidden recruitment is described using only the public Chronicle wording; private planning and unrevealed Court identities stay excluded.

When control reaches a connected player, the game opens any outstanding explanations automatically. On a shared device, each incoming seat gets its own recap only after **Ready**, including when resuming an autosave. A live pass or year-end table already offered to that seat is not repeated on handover. New actions arriving during playback append once. Skipping a recap dismisses that queue for automatic playback.

The **Since my last turn** control and a fresh connection always offer the complete personal recap. The per-seat record of offered steps exists only in memory and resets when changing games or rewinding with Undo.

## Court-inspired visual language

Warm paper, dark printed outlines, olive foliage, crimson geometry, blue thorns and gold stems extend the supplied Court artwork onto the existing Tabletop composition. Resource cards remain legible; ordinary Noble markers remain rank and suit, with the complete original illustrations confined to draw, play, inspection and those explicit recap events. The artwork bytes are unchanged. No additional raster assets or external fonts are required.

On the board, phase, season, Year and personal Harvest-to-Poker arrivals receive a nonblocking suit cue naming the current destination, the acting player and its rules. Cues wait behind Court reveals, shared-device handover, combat and recap. Closing the recap returns directly to Current Action.

`tests/recap.test.js` and the standalone interaction checks cover queue completeness, personal anchors, automatic skips, hidden recruitment and Court spoils, all recorded battles, later terminal events, pause/back/skip, static reduced motion and append deduplication. `scripts/browser-presentation.mjs` checks the actual modular and generated interfaces, native setup/reveal/handover, refresh recap, rendered dice motion/arithmetic, local playback controls, native reduced motion and touch landscape bounds. It runs in the separate browser CI job and retains screenshots. Visual tuning remains subject to playtest feedback; this is not a claim of final artistic parity.
