isolated vm instance for executing unsafe javascript code via http requests

## Calling bot commands

`command(name, ...args)` (or `c`) runs one of PotatBotat's commands as the chatter whose code
this is and resolves with what the bot answered:

```js
const age = await command('accountage', 'forsen');
```

When the command refuses or fails it throws an `Error` with the bot's message.

It works when:

- `nats` in `config.json` points at the bus the bot is on (`host`, `port`, and `token` or
  `user` and `pass`), and
- the eval request carries the `bridge` the bot sends with the code, `{ subject, ticket }`.

The primary process asks the bot on `bridge.subject`, which must be a
`potatbotat.eval-bridge.*` subject, with `{ ticket, text }`. The bot reads who calls and where
from its own copy of the chatter's message, never from the request. `commandTimeout` (ms,
10000 by default) is how long a call waits.
