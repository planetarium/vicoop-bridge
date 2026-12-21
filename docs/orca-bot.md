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

Run `vicoop-client start --backend orca-bot --config /absolute/path/orca.json`. Use one persistent client home per installation. The backend uses its bundled card and rejects custom cards. It supports up to 12 KiB of UTF-8 text per request, working status, heartbeats and a final text message. Token streaming and approval forwarding are unavailable.

## Same-host files

Set `"local_files": true` inside `backends.orca-bot` and restart the daemon. This is off by default. It requires `"environment": "local"` and a bot that can read and write the daemon's task directory. The client and bot must see the same filesystem paths. A Linux server running both processes can use local mode. A paired environment rejects this setting.

- Send up to four nonempty files totaling 5 MiB per request. Use A2A file parts with standard padded Base64 bytes, or bridge-managed references when the gateway advertises them. Arbitrary URLs and caller-supplied paths are never fetched. Managed downloads require a public HTTPS storage endpoint without redirects.
- The client creates a private directory for each execution and stages the inputs in order as `input-1.ext`, `input-2.ext` and so on. It uses a short alphanumeric extension or defaults to `.bin`. Refer to files by order in your instructions. The bot sees the generated paths through the prompt and uses its own tools to access them.
- Ask for a file by name, for example “Reverse the attached bytes and return result.bin”. The bot is instructed to write `return-result.bin` directly in the task directory. After verifying the reply, the client emits each `return-` file as a separate A2A artifact with the prefix removed. Other files and paths in the reply are ignored. Only regular nonempty files are supported. Links, subdirectories with the prefix and invalid names fail the task. The same four-file and 5 MiB aggregate limits apply to outputs. Use names starting with a letter, digit, underscore or hyphen, with spaces and dots also allowed after the first character (120 characters and 200 UTF-8 bytes maximum).
- This controls which files the bridge collects. It cannot restrict what the bot can read or copy using its own permissions. Treat returned files as untrusted. If the bot only describes a file without saving it with the prefix, the caller receives text only.
- The client removes the task directory after successful delivery preparation, cancellation or timeout. A disconnect with a pending receipt can leave it for recovery. A crash, directory replacement or failed cleanup can leave files under `orca-files-<uuid>` in the client home. Inspect them only after the bot has stopped. Keep the directory intact to resume the original execution.

## Verify before use

Repeat on **both** local and paired test bots before rollout. Run the daemon without an interactive terminal. From the authorized identity use the [remote test flow](remote-testing.md) to send “Remember the word aubergine and reply OK”, then “Which word did I ask you to remember?” in a fresh task. Check for one submission per task, the answer “aubergine” and no marker in either A2A response. Verify a second identity cannot submit. For local file mode, also send a small binary fixture and check that the returned artifact has the expected bytes.

## Delivery and recovery

The CLI receipt records admission. The bridge waits for an owned successful turn, requires the exact prompt and a final answer wrapped in that job's random marker, then checks the turn again for conversation replacement. Orca history lacks turn IDs. A shared turn, intervening user message, missing marker, clipped prompt (only 100 entries are read), unexpected output or a cleared conversation can prevent delivery. A bot that cannot follow the marker instruction is incompatible.

The client records task, message, execution, request ID and a prompt digest in `orca-bot.sqlite` under its config directory. A competing task fails busy. If an uncertain send reports a request ID, the bridge waits on that ID without sending again. The identical execution can resume waiting on a saved receipt after a disconnect. Never retry with a new task ID to resolve an uncertain send. Independent HTTP requests with new IDs are outside this protection.

Cancel, shutdown and timeout stop local CLI work and suppress late answers. The CLI exposes no turn cancellation command. The bot can continue running tools. Inspect the dedicated chat on the configured host and resolve any pending approval there. If a send lost its receipt, a wait failed or a task was canceled, the chat remains reserved across restarts. Stop the daemon and inspect `SELECT task, execution, request, state FROM jobs WHERE state != 'done';` in the SQLite file. Confirm the original work has stopped before moving to a fresh dedicated chat with a new UUID. Preserve the database to prevent duplicates. Do not clear a busy chat to reuse it.
