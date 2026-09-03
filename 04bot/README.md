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

`--cmd` takes a command **without** the leading `::` and can be repeated. `--trace` prints every
server packet, which is how you find a desync. `--help` lists the rest.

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

## Limits

It speaks only as much protocol as it needs: it does not render, walk, or click on things. It
decodes messages and zone updates (locs and objs) and skips everything else by length, so the
world view knows only about entities the server has announced since login - not the static
scenery baked into the map. Player position is tracked to the zone (8 tiles) from
`REBUILD_NORMAL`, since exact position lives in the bit-packed player info block. It logs out via the logout interface
button, because a dropped socket leaves the session alive until the server's 60s response timeout
and the next run is then refused with "already logged in".
