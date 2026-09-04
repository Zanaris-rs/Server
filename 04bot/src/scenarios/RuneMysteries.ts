import assert from 'assert';

import { Session } from '../Session.js';

/**
 * Plays Rune Mysteries start to finish and asserts the quest state after each stage.
 *
 * The route is Duke Horacio -> Sedridor -> Aubury -> Sedridor, and the quest varp is the thing
 * being tested: chat text proves a dialogue ran, but only `%runemysteries` proves the quest
 * actually advanced.
 *
 * Positions are teleports rather than walks. The server trusts client waypoints
 * (`clientRoutefinder`), so a bot cannot route itself through a castle staircase or into a
 * basement - and pathfinding is not what this test is about.
 */
const DUKE = { x: 3212, z: 3220, level: 1 }; // Lumbridge castle, first floor
const SEDRIDOR = { x: 3103, z: 9571, level: 0 }; // Wizards' Tower basement
const AUBURY = { x: 3253, z: 3402, level: 0 }; // Varrock rune shop

const STARTED = 1;
const GAVE_TALISMAN = 2;
const GOT_PACKAGE = 3;
const GAVE_PACKAGE = 4;
const GOT_NOTES = 5;
const COMPLETE = 6;

export async function runeMysteries(s: Session): Promise<void> {
    s.log('checking the quest has not already been done');
    assert.strictEqual(await s.questVar(), 0, 'this account has already started Rune Mysteries');

    // --- 1. the Duke gives you a talisman -------------------------------------------------
    s.log('step 1/4: Duke of Lumbridge');
    await s.teleport(DUKE.x, DUKE.z, DUKE.level);
    await s.talk('duke_of_lumbridge');

    await s.choose(1); // "Have you any quests for me?"
    await s.choose(1); // "Sure, no problem."
    await s.expect(/air talisman/i, 30000);
    await s.idle(); // a mesbox pauses; the state changes only once it is clicked through

    assert.strictEqual(await s.questVar(), STARTED, 'talking to the Duke did not start the quest');
    assert.ok((await s.invCount('air_talisman')) > 0, 'the Duke did not hand over the talisman');

    // --- 2. Sedridor takes the talisman and gives a package -------------------------------
    s.log('step 2/4: Sedridor, Wizards’ Tower basement');
    await s.teleport(SEDRIDOR.x, SEDRIDOR.z, SEDRIDOR.level);
    await s.talk('head_wizard');

    // Run the whole conversation before asserting anything. A `::` command executes a script of
    // its own, and doing that while a dialogue sits paused on p_pausebutton disturbs it - which
    // silently stalled this quest at the talisman handover until the checks were moved out.
    await s.choose(3); // "I'm looking for the head wizard."
    await s.choose(1); // "Ok, here you are."
    await s.expect(/hand the Talisman/i, 30000);
    await s.choose(1); // "Yes, certainly."
    await s.expect(/gives you a package/i, 40000);
    await s.idle();

    assert.strictEqual(await s.questVar(), GOT_PACKAGE, 'did not receive the research package');
    assert.ok((await s.invCount('research_package')) > 0, 'the package is not in the inventory');

    // --- 3. Aubury takes the package, then hands over his notes ---------------------------
    s.log('step 3/4: Aubury, Varrock rune shop');
    await s.teleport(AUBURY.x, AUBURY.z, AUBURY.level);
    await s.talk('aubury');

    await s.choose(3); // "I have been sent here with a package for you."
    await s.expect(/hand Aubury the research package/i, 30000);
    await s.idle();

    assert.strictEqual(await s.questVar(), GAVE_PACKAGE, 'Aubury did not take the package');

    // he asks you to talk to him again once he has read it
    s.log('       talking to Aubury again for the notes');
    await s.wait(2000);
    await s.talk('aubury');
    await s.expect(/research notes/i, 30000);
    await s.idle();

    assert.strictEqual(await s.questVar(), GOT_NOTES, 'Aubury did not hand over the research notes');
    assert.ok((await s.invCount('research_notes')) > 0, 'the notes are not in the inventory');

    // --- 4. back to Sedridor to finish ----------------------------------------------------
    s.log('step 4/4: back to Sedridor');
    await s.teleport(SEDRIDOR.x, SEDRIDOR.z, SEDRIDOR.level);
    await s.talk('head_wizard');
    await s.expect(/completed|Mysteries Of The Runes/i, 60000);
    await s.idle();

    assert.strictEqual(await s.questVar(), COMPLETE, 'the quest did not complete');
    s.log('Rune Mysteries complete.');
}
