# Telegram bot for ULTRON — setup guide

## Before you start: can this computer reach Telegram?

The bridge talks to `api.telegram.org`. On the office laptop this was **blocked** when tested on 13 Dec (the TLS handshake
fails), so the bot will not work there. Test it yourself:

```powershell
curl.exe -s -o NUL -w "%{http_code}`n" https://api.telegram.org    # 302 or 200 = reachable, 000 = blocked
```

If it prints `000`, Telegram is not an option on that machine. Everything else works without it (the app is the main
channel). You can still use the bot if the bridge runs on a computer that can reach Telegram (for example a personal PC),
or ask IT to allow `api.telegram.org`.

What the bot is for:

- **Notifier:** it messages you when a task needs your approval and when a task finishes.
- **Backup command channel:** you can send it a plain request when you do not have the app. These requests run
  **read-only** (search, look things up, read files). Anything that changes the computer is refused and you are told to
  send it from the app.
- **Never an approver.** Approvals are accepted only from the app, signed with your phone's device key. There is no
  `/approve` command and there never will be.

Telegram chats are **not end-to-end encrypted**, so Telegram (the company) can read what you send and what the bot
replies. Do not send passwords, keys or private documents through it. The app is end-to-end encrypted; Telegram is not.

## 1. Create the bot (2 minutes, on your phone or desktop Telegram)

1. Open Telegram and start a chat with **@BotFather** (the official one has a blue tick).
2. Send `/newbot`.
3. **Name:** anything you like, e.g. `ULTRON`.
4. **Username:** must end in `bot` and be unique. Bot usernames are public and searchable, so make it hard to guess:
   `ultron_7f3k9q_bot`, not `ultron_bot`.
5. BotFather replies with a **token** like `123456789:AAH…`. It is a password for the bot.
   - Do not paste it in chats, screenshots, git or the app.
   - Keep it only in `bridge.json` (or the `ULTRON_BRIDGE_TELEGRAM_BOT_TOKEN` environment variable).

## 2. Lock the bot down (BotFather settings)

Send these to @BotFather, choosing your bot each time:

| Command | Set it to | Why |
|---|---|---|
| `/setjoingroups` | **Disable** | The bot can never be added to a group, so nobody else can talk to it there |
| `/setprivacy` | **Enable** (default) | Only matters in groups, but keep it on |
| `/setinline` | leave **off** | No inline mode |
| `/setcommands` | send `/empty` | The bridge uses no slash commands in normal use |
| `/setabouttext` | `Private bot. Not for public use.` | Tells strangers to go away |
| `/setdescription` | `Private. Not for public use.` | Same |
| `/setuserpic` | optional | Cosmetic |

Leave payments, games, web apps and domains **unconfigured**.

## 3. Find your chat id (one time)

The bridge only listens to chat ids on an allow-list. To learn yours:

1. In `bridge.json` set:
   ```json
   "telegram": { "botToken": "<your token>", "allowedChatIds": [], "pairingMode": true }
   ```
2. Start the bridge (`npm start` in `bridge/`). It prints a warning that pairing mode is on.
3. In Telegram open your bot and send `/start`. It answers `Your chat id is 123456789`.
4. Put that number in the allow-list and **turn pairing mode off**:
   ```json
   "telegram": { "botToken": "<your token>", "allowedChatIds": [123456789], "pairingMode": false }
   ```
5. Restart the bridge.

From now on the bot ignores every other chat completely (no reply, no error). In pairing mode it only ever tells a
stranger their own chat id and creates no job; still, leave pairing mode off whenever you are not using it.

## 4. Check it works

1. With the core (`python -m ultron_agent serve`) and the bridge running, message the bot:
   `what is the weather in Pune?` — you should get the answer back.
2. Message: `delete the file C:\temp\x.txt` — the bot must answer that it needs approval from the app and did nothing.
3. From the app, send a task that needs approval; the bot messages `Approval needed: …`. Approve or deny **in the app**.

## 5. Safety checklist

- [ ] Telegram account has **two-step verification** (Settings → Privacy and Security) and an app passcode.
- [ ] `allowedChatIds` contains only your own id; `pairingMode` is `false`.
- [ ] The token is not in git, chats or screenshots. If it leaks: @BotFather → `/revoke` → pick the bot → put the new
      token in `bridge.json` and restart the bridge.
- [ ] Only one bridge uses this token. Two copies make Telegram answer `409 Conflict: terminated by other getUpdates
      request`; the bridge logs it and the second one stops receiving.
- [ ] You never send secrets through the bot.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Bot never replies | Bridge not running; wrong token; your chat id is not in `allowedChatIds`; or the corporate network blocks `api.telegram.org` (try `curl https://api.telegram.org` from the laptop). The app keeps working without Telegram |
| "The laptop agent is not running right now." | The Python core is not running or the bridge cannot reach it: start `python -m ultron_agent serve` |
| Log says `Telegram has no allowed chat ids` | You turned pairing mode off before adding your id |
| 409 Conflict in the log | Another process is polling the same bot token |
| Replies are cut at about 4,000 characters | Telegram's message limit; ask for a shorter answer |

Messages sent to the bot **while the bridge is off are discarded** on purpose, so a stale command can never run later.
