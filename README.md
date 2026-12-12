isolated vm instance for executing unsafe javascript code via http requests

## Calling bot commands

`command(name, ...args)` (or `c`) runs one of PotatBotat's commands as the chatter whose code
this is and resolves with what the bot answered:

```js
const age = await command('accountage', 'forsen');
```

When the command refuses or fails it throws an `Error` with the bot's message.

It works for code the bot sends over `/socket` with `commands: true`. The server sends each call
back to that same client only, as `{ opcode: 4008, data: { id, run, text } }`, where `run` is the
eval request's `id`. The bot answers with `{ id, found, res, error }`, the shape of
`POST /execute`'s answer. The bot reads who calls and where from its own copy of the chatter's
message, never from the call. Code sent over HTTP can not call commands.

A run can call 10 commands, 3 at a time. `commandTimeout` (ms, 10000 by default) is how long a
call waits.
