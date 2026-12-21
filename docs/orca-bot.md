# Orca Bot backend (experimental)

Use an existing bot and a dedicated, open chat on the local runtime or a paired Orca server. Every task, including a new A2A context, continues that conversation. The bot retains its agent, tools, memory and permissions. Anyone who can call the bridge can ask it to use the owner's files and connected accounts. A separate chat provides no credential isolation. Use a dedicated low-privilege bot, a private OS account and one trusted caller. Prompts are visible in the CLI process arguments and Orca history.

## Configure the daemon

1. Deploy the matching gateway first. Follow [client installation](install-client.md) and register with exactly one direct grant. For example, run `vicoop-client agent register --agent-id "$AGENT_ID" --caller "eth:0x<40-lowercase-hex>"`. Check with `vicoop-client agent callers list "$AGENT_ID"`. The client requires the gateway's single-caller assertion, a matching authenticated v2 principal and an execution ID. Public, multi-caller, delegated and legacy assignments fail closed.
2. As the daemon user, install the Orca CLI and ensure the runtime is available without a sender terminal. Use the absolute path to Orca IDE's CLI (typically `orca-ide` on Linux). For a remote server obtain a private pairing code from the server, run `orca environment add --name worker --pairing-code "$PAIRING_CODE"` once, then copy the saved UUID from `orca environment list --json`. Keep the pairing code out of the bridge configuration.
3. Create a dedicated chat in Orca. Set `HOST` to `local` or the saved environment UUID. Check `orca bot list --environment "$HOST" --json` and `orca bot chats --bot "Bridge test" --environment "$HOST" --json`. Use the exact bot name and the raw UUID of a row with both `home` and `closed` false. Never share the chat with other users, automations or bridge installations.
4. Save this overlay as a private file, replacing the examples with the actual executable, host, bot, chat and exact caller grant. An API key principal such as `apikey:alice` uses the key ID only.

```json
{
  "backend": "orca-bot",
  "backends": {
    "orca-bot": {
      "executable": "/usr/local/bin/orca",
      "environment": "local",
      "bot": "Bridge test",
      "chat": "d7319d48-9588-4663-95ed-b8aa61bd3132",
      "caller": "apikey:alice",
      "task_timeout_ms": 300000
    }
  }
}
```

Run `vicoop-client start --backend orca-bot --config /absolute/path/orca.json`. Use one persistent client home per installation. The backend uses its bundled card and rejects custom cards. It supports up to 12 KiB of UTF-8 text per request, working status, heartbeats and a final text message. Files, token streaming, extensions and approval forwarding are unavailable.

## Verify before use

Repeat on **both** local and paired test bots before rollout. Run the daemon without an interactive terminal. From the authorized identity use the [remote test flow](remote-testing.md) to send “Remember the word aubergine and reply OK”, then “Which word did I ask you to remember?” in a fresh task. Check for one submission per task, the answer “aubergine” and no marker in either A2A response. Verify a second identity cannot submit. Real bot round trips remain unverified pending dedicated test bots.

## Delivery and recovery

The CLI receipt records admission. The bridge waits for an owned successful turn, requires the exact prompt and a final answer wrapped in that job's random marker, then checks the turn again for conversation replacement. Orca history lacks turn IDs. A shared turn, intervening user message, missing marker, clipped prompt (only 100 entries are read), unexpected output or a cleared conversation can prevent delivery. A bot that cannot follow the marker instruction is incompatible.

The client records task, message, execution, request ID and a prompt digest in `orca-bot.sqlite` under its config directory. A competing task fails busy. If an uncertain send reports a request ID, the bridge waits on that ID without sending again. The identical execution can resume waiting on a saved receipt after a disconnect. Never retry with a new task ID to resolve an uncertain send. Independent HTTP requests with new IDs are outside this protection.

Cancel, shutdown and timeout stop local CLI work and suppress late answers. The CLI exposes no turn cancellation command. The bot can continue running tools. Inspect the dedicated chat on the configured host and resolve any pending approval there. If a send lost its receipt, a wait failed or a task was canceled, the chat remains reserved across restarts. Stop the daemon and inspect `SELECT task, execution, request, state FROM jobs WHERE state != 'done';` in the SQLite file. Confirm the original work has stopped before moving to a fresh dedicated chat with a new UUID. Preserve the database to prevent duplicates. Do not clear a busy chat to reuse it.
