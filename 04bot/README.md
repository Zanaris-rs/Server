# 04bot

A headless client that logs in to the local server, runs `::` commands, and prints the game
messages the server sends back. It exists so changes can be verified without driving the real
canvas client by hand.

```sh
cd 04bot
npm install
npx tsx src/index.ts --cmd "~loc ghost_chest_closed"
npx tsx src/index.ts --user tester --cmd "give dragon_scimitar 1" --cmd "~maxme"
```

`--cmd` takes a command **without** the leading `::` and can be repeated. `--trace` prints every
server packet, which is how you find a desync. `--help` lists the rest.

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

**Zone sub-packets share the main opcode space.** `ServerGameZoneProt` (LOC_ADD_CHANGE is 90,
OBJ_ADD is 60, ...) follows an `UPDATE_ZONE_*_FOLLOWS` header as ordinary top-level packets. Miss
them and the reader desyncs the first time a loc or obj changes near you - which is easy to blame
on your own change instead. The generator merges both classes and fails loudly on a collision.

## Limits

It speaks only as much protocol as it needs: it does not render, walk, or click on things. It
reads `MESSAGE_GAME` and skips everything else by length. It logs out via the logout interface
button, because a dropped socket leaves the session alive until the server's 60s response timeout
and the next run is then refused with "already logged in".
