# 04bot

A headless client that logs in to the local server, runs `::` commands, and prints the game
messages the server sends back. It exists so changes can be verified without driving the real
canvas client by hand.

```sh
cd 04bot
npm install
npm run gui                                        # watch page on http://localhost:4004
npx tsx src/index.ts --cmd "~loc ghost_chest_closed"   # one-shot, prints replies
```

`--cmd` is repeatable and takes either an **action** or a `::` command; anything that is not a
known verb is treated as a command, so `~loc ghost_chest_closed` just works. The same language is
accepted by the watch page's command box.

| verb | |
| --- | --- |
| `walk <x> <z> [run]` | move |
| `oploc <x> <z> <locId> [op]` | interact with scenery, op 1-5 |
| `opobj <x> <z> <objId> [op]` | interact with a ground item |
| `opnpc <slot> [op]` | interact with an npc - see the note below |
| `opheld <obj> <slot> <com> [op]` | use an inventory item |
| `button <component>` / `continue <component>` | interface clicks and dialogue |

```sh
npx tsx src/index.ts --cmd "~loc ghost_chest_closed" --cmd "oploc 3094 3106 12000"
#   The chest creaks open...
```

`--trace` prints every server packet, which is how you find a desync. `--help` lists the rest.

### Two things about acting

**Walking does not pathfind.** With `node.clientRoutefinder: true` (the engine default) the server
trusts the waypoints it is given, because the real client routes before sending. A single distant
point therefore walks in a straight line and stops at the first obstacle. Pass a full path, or set
`clientRoutefinder: false` so the server routes to the last point - usually what a scripted test
wants.

**`opnpc` takes a slot, not a type.** The wire identifies an npc by its index in the player's local
list, which is only knowable by decoding `NPC_INFO` - a bit-packed block this bot does not read
yet. Locs and objs are addressed by coordinate and type, so they need no such tracking and work
today. Talking to npcs is the next piece.

## The watch page

`npm run gui` logs in, serves a page, and stays connected until ctrl+c. It shows:

- **live messages** - everything the server says, as it says it
- **a world view** - the 104x104 tile build area around the bot, with every loc and obj the server
  reports, freshly-changed ones outlined. Hover a tile for its coordinate and what is on it
- **a command box** - type a command, watch the result arrive

The world view is reconstructed from the packet stream, which is what makes it useful for
debugging: it shows the id the server *actually* placed. A loc spawning as the wrong type is
obvious here and invisible in the real client.

Give each run a distinct `--user` if you stop one abruptly; the previous session stays alive until
the server's 60s timeout and the next login is refused with "already logged in".

## Requirements

- The server must be running, with `node.production: false` in `engine/data/config/world.json`.
  `::` commands are gated on that, and it is also what grants the bot staff level 4.
- Keep the username and password short. The dev RSA key is 512-bit and the whole login block has
  to fit inside one modulus.

## How it works

Straight RS2 login against the TCP game port, then the encrypted packet stream:

1. Send opcode `14`; read 8 ignored bytes, a status byte, and the 8-byte server seed.
2. Build the login block (magic `10`, four ISAAC seed words, uid, username, password), RSA it,
   and send opcode `16` with the revision, the cache CRCs and the encrypted block.
3. Expect `[2, staffmodlevel, 1]`.
4. From there every opcode is ISAAC-masked: outgoing uses the seed the client chose, incoming uses
   that seed with 50 added to each word, matching the server's `encryptor`/`decryptor` pair.

`src/ServerProt.ts` is generated - run `npm run gen:prot` after changing the engine's protocol.

## Two things that will bite you

**Use `private.pem`, not `public.pem`.** The checked-in `engine/data/config/public.pem` has its
modulus and exponent transposed (n is 32 bytes, e is 64), which is structurally impossible, so it
cannot encrypt anything the server can read. The bot reads the public halves out of the private key
instead and refuses any key whose exponent exceeds its modulus.

**`UPDATE_ZONE_PARTIAL_ENCLOSED` carries its own zone header.** Two bytes of zone offset come
before the packed sub-packets, inside the same length. Parse from byte 0 and the offset is read as
an opcode, so every enclosed update is silently dropped.

**Zone sub-packets share the main opcode space.** `ServerGameZoneProt` (LOC_ADD_CHANGE is 90,
OBJ_ADD is 60, ...) follows an `UPDATE_ZONE_*_FOLLOWS` header as ordinary top-level packets. Miss
them and the reader desyncs the first time a loc or obj changes near you - which is easy to blame
on your own change instead. The generator merges both classes and fails loudly on a collision.

## Scenarios

An end-to-end quest test. Each run creates a fresh character, so it always starts from nothing.

```sh
npm run scenario                               # headless, prints progress
npx tsx src/scenario.ts --gui                  # watch the log and world view in a page
npx tsx src/scenario.ts --attach               # drive YOUR character in the real client
npx tsx src/scenario.ts --show-dialogue         # print every line the npcs say
```

### Watching it

`--gui` serves the watch page on :4004 and waits six seconds before starting, so you can open it
first. Dialogue is forwarded there too, so the whole conversation streams past as it happens.

`--attach` is the one worth using. It starts the proxy, serves the client on :8899, and waits:

```
Open http://localhost:8899/rs2.cgi and log in.
The scenario starts once you are in game.
```

Log in on a character that has not started the quest, and five seconds later it plays the quest
**as your character, in the real 3D client**, while you watch. The proxy re-masks every opcode on
its own keystream, so acting on the session never disturbs the client - verified by driving a full
quest through a live session with no desync.

`src/scenarios/RuneMysteries.ts` plays the quest start to finish - Duke Horacio, Sedridor, Aubury,
Sedridor - and asserts `%runemysteries` after every stage. Chat text only proves a dialogue ran;
the varp is what proves the quest advanced.

Four things had to exist before a quest could be driven at all, and each is worth knowing:

- **Npc slots.** `OPNPC` addresses an npc by its index in the player's local list, which is only
  knowable by decoding the bit-packed `NPC_INFO` block (`src/NpcTracker.ts`).
- **Dialogue text is not chat.** `~chatnpc` and `~mesbox` set interface text (`IF_SETTEXT`), not
  `MESSAGE_GAME`, so a scenario watching the message channel sees nothing of a conversation.
- **Continues need no component.** `ResumePauseButtonHandler` ignores its payload entirely - it
  only checks that a script is paused - so "click to continue" works with any id. Choices are
  different: they need `IF_BUTTON` on the right `multi2`/`multi3` option component.
- **A `::` command mid-dialogue disturbs it.** Running a debugproc while a script sits on
  `p_pausebutton` stalled the quest at the talisman handover until the assertions were moved out
  of the conversation.

And one that cost a debugging round: **`~mesbox` pauses**. The text "gives you a package" is on
screen a beat before the `inv_add` and varp assignment that follow it, so asserting on the text
reads the state too early. `Session.idle()` waits for the conversation to go quiet instead.

Positions are teleports, via a `testkit` content plugin, because the server trusts client
waypoints and a bot cannot route itself up a castle staircase or into a basement.

## The re-framing proxy

`src/proxy/` is a man-in-the-middle for the game socket that can act on the player's behalf, so a
test can drive the character you are watching.

```sh
npx tsx src/proxy/cli.ts                 # game socket on 43600, client served on 8899
```

Then open **http://localhost:8899/rs2.cgi** in any browser and play normally. The client builds
its socket url from `location.host`, so loading it from here is all it takes - nothing in the
client is modified, or even aware. A test can then act on that session while you watch.

The headless bot can go through it too, over either transport:

```sh
npx tsx src/index.ts --port 43600 --cmd "~maxme"            # tcp
npx tsx src/index.ts --ws --port 8899 --cmd "~maxme"        # websocket, same path as the browser
```

**Why a full proxy rather than injecting into the client's socket.** Opcodes are masked by a
keystream that the client also drives, one int per packet. Injecting a single packet shifts every
later client packet by one int and the server starts reading garbage. So the proxy terminates both
ends: it runs its own login to the server with its own seed and re-masks every opcode in transit.
The two keystreams are then independent and it can speak to the server whenever it likes.

Reading the client's seed needs its login block, which is RSA'd to the server, so the proxy holds
the server's private key. That is fine here and only here - this is a harness for a server we run,
and it is not something to point at anyone else's.

**Two sockets arrive and they are told apart by the client's first byte**, exactly as the engine
does it: 14 opens a game session, 15 opens the on-demand cache. The game socket is re-framed; the
cache socket is relayed byte-for-byte, since it carries no game state. Miss that split and the
client never finishes loading.

Verified end to end:

- the proxy injected a loc spawn on a live session, the server acted, the zone update came back
  re-framed, and the client decoded loc 12000 at the right tile - while the client's own
  `::~maxme` kept working, ~350 packets, no desync
- the real browser client loads through it to the login screen and streams its cache over the
  relayed socket ("Loading extra files")

## Limits

It speaks only as much protocol as it needs: it does not render, walk, or click on things. It
decodes messages and zone updates (locs and objs) and skips everything else by length, so the
world view knows only about entities the server has announced since login - not the static
scenery baked into the map. Player position is tracked to the zone (8 tiles) from
`REBUILD_NORMAL`, since exact position lives in the bit-packed player info block. It logs out via the logout interface
button, because a dropped socket leaves the session alive until the server's 60s response timeout
and the next run is then refused with "already logged in".
