---
name: zalo
version: 0.3.0
description: >-
  Zalo Bot Platform communication channel (polling + webhook modes).
  Use when: (1) replying to Zalo messages (DM or allowed group),
  (2) sending proactive messages or media (images, stickers) to Zalo users or groups,
  (3) managing DM access control (dmPolicy: open/allowlist/owner/pairing, dmAllowFrom list),
  (4) managing group access control (groupPolicy, per-group allowFrom),
  (5) configuring the bot (admin CLI, delivery mode, webhook settings, DM welcome, voice transcription),
  (6) troubleshooting Zalo bot connection, polling, webhook, and local permission issues with doctor diagnostics.
  Config at ~/zylos/components/zalo/config.json. Service: pm2 zylos-zalo.
type: communication

c4:
  delivery: stdin
c4_capabilities:
  attachments: true

lifecycle:
  npm: false
  service:
    type: pm2
    name: zylos-zalo
    entry: src/index.js
  data_dir: ~/zylos/components/zalo
  hooks:
    configure: hooks/configure.js
    post-install: hooks/post-install.js
    pre-upgrade: hooks/pre-upgrade.js
    post-upgrade: hooks/post-upgrade.js
  preserve:
    - config.json
    - dm-pairing.json
    - seen-dm-users.json
    - .owner-bound
    - logs/
    - media/

upgrade:
  repo: zylos-ai/zylos-zalo
  branch: main

config:
  required:
    - name: ZALO_BOT_TOKEN
      description: "Zalo Bot Platform token (numeric_id:secret format, from bot.zaloplatforms.com)"
      sensitive: true

http_routes:
  - path: /zalo/webhook
    target: http://localhost:3464
    type: reverse_proxy
    description: "Zalo Bot webhook endpoint (webhook delivery mode only)"

dependencies:
  - comm-bridge
---

# Zalo Bot

Zalo Bot Platform messaging component for Zylos Agent.

Depends on: comm-bridge (C4 message routing).

## Sending Messages

Send attachments per the comm-bridge rules.

Via C4 Bridge (always use stdin form):
```bash
cat <<'EOF' | node ~/zylos/.claude/skills/comm-bridge/scripts/c4-send.js "zalo" "<chat_id>"
message
EOF
```

Or directly (for testing):
```bash
node ~/zylos/.claude/skills/zalo/scripts/send.js "<chat_id>|type:dm" "message"
```

`send.js` derives DM vs group from the chat id (`zgr-...` = group, plain
alphanumeric = DM; ids in `groups` config or with any inbound record logged as
a group are groups). DMs from other ids (e.g. containing `-` or `_`) are
refused inbound with a notice, since no reply could be sent. A `type:` that disagrees with the real type, or an id whose type
cannot be determined, is refused. Admin pairing notices (`admin|...`) are not
replyable: write to the owner through `<owner user_id>|type:dm`.

## Session Groups (multi-session Core)

With a zylos-core that supports multi-session, each inbound message carries a
session group, so every Zalo chat gets its own conversation thread. Replies
still go through the same `reply via` path.

| Conversation | Session group | Example |
|---|---|---|
| Private chat | `dm-<chat id>` | `dm-1234567890123456789` |
| Group | `group-<chat id>` | `group-zgr-0d5ae61ad6743f2a6665` |
| Owner pairing notices | `admin` | `admin` |

- The type is decided by the chat id, not the endpoint's `type`: Zalo group
  ids start with `zgr-` and always map to `group-<id>` (including older
  endpoints without a type); a `zgr-` id with `type:dm` is an error and
  `scripts/session-group.js` exits 1. Other ids map to `dm-<id>` unless the component
  wrote `type:group`.
- The group is passed only if the installed Core lists `--session-group` in
  `c4-receive-options.json`; older Cores behave exactly as before.

```bash
node ~/zylos/.claude/skills/zalo/scripts/session-group.js "<endpoint>"
```

## Outbound Policy

`send.js` checks the destination with the inbound rules before sending:
- **Private chat:** only the owner or users the DM policy allows. A reply to a
  message the component accepted (found in its chat log) is also allowed while
  that sender is still allowed.
- **Group:** groups the group policy allows (`open`, or listed for
  `allowlist`). In a group that is not allowlisted, only a reply to a message
  the owner sent there (found in the component log). `disabled` blocks all
  group sends, matching inbound.
- Blocked sends exit 1 with `outbound blocked`; nothing is sent or recorded.

## Media Messages

```bash
# Send image (preflights public HTTPS URLs; local images are rehosted when configured)
cat <<'EOF' | node ~/zylos/.claude/skills/comm-bridge/scripts/c4-send.js "zalo" "<chat_id>"
[MEDIA:image]https://example.com/photo.jpg
EOF

# Send sticker
cat <<'EOF' | node ~/zylos/.claude/skills/comm-bridge/scripts/c4-send.js "zalo" "<chat_id>"
[MEDIA:sticker]<sticker_id>
EOF
```

Inbound Zalo photo, file, voice, video, and GIF events are downloaded to
`media/` where supported and forwarded to C4 as file attachments or clear
placeholders. Link, location, and sticker events are forwarded as structured
text placeholders. The default max inbound media size is 10 MB and can be
adjusted with `message.mediaMaxMb` in config.

Outbound `[MEDIA:image]` sends preflight public HTTPS URLs before calling Zalo.
Local image paths, and remote URLs that fail preflight but download as images,
are rehosted under `media.publicDir` and sent as `media.publicBaseUrl/<file>`.
By default these derive to `~/zylos/http/public/media` and
`https://<domain>/public/media` from `webhookUrl` or `DOMAIN`.

Official Zalo Bot Platform voice notes are currently delivered as
`message.unsupported.received` with metadata only and no audio URL. The channel
cannot transcribe those messages yet; for authorized senders it replies with a
friendly fallback asking the user to type the message instead.

## Config Location

- Config: `~/zylos/components/zalo/config.json`
- Logs: `~/zylos/components/zalo/logs/`
- Inbound media: `~/zylos/components/zalo/media/`
- DM pairing queue: `~/zylos/components/zalo/dm-pairing.json`
- First-contact DM welcome state: `~/zylos/components/zalo/seen-dm-users.json`
- Durable owner marker: `~/zylos/components/zalo/.owner-bound`

## Environment Variables

Required in `~/zylos/.env`:

```bash
# Zalo Bot Platform token (required, from bot.zaloplatforms.com)
ZALO_BOT_TOKEN=123456789:abc123secret
```

Alternatively, set `botToken` directly in `config.json` (takes precedence over
the env variable when both are present).

Optional transcription environment:

```bash
# Enables OpenAI API fallback when voiceTranscription is "auto" or "api"
OPENAI_API_KEY=sk-...

# Required for whisper-cli / whisper local transcription when using local mode
WHISPER_MODEL=/path/to/ggml-model.bin
```

## Delivery Modes

**Polling (default):** No public URL needed. Set `"delivery": "polling"` in config.

**Webhook (production):** Caddy terminates HTTPS and proxies `/zalo/webhook` to
the local webhook listener on `webhookPort` (default 3464). The internal
record-outgoing API runs on a separate `internal_port` (default 3462, localhost
only).

```json
{
  "delivery": "webhook",
  "webhookUrl": "https://your-domain.com/zalo/webhook",
  "webhookSecret": "your-secret",
  "webhookPath": "/zalo/webhook",
  "webhookPort": 3464
}
```

Webhook mode verifies the secret with timing-safe comparison, rate-limits
requests, and ignores duplicate event/chat/message ids during the configured
dedup window. `webhookSecret` is required in webhook mode.

## Service Management

```bash
pm2 status zylos-zalo    # Check status
pm2 logs zylos-zalo      # View logs
pm2 restart zylos-zalo   # Restart service
```

## Owner

First user to send a private message becomes the owner (admin).
Owner bypasses DM policy and per-group allowlist checks. However,
`groupPolicy: disabled` blocks all group messages, including from the owner.

Owner info stored in config.json:
```json
{
  "owner": {
    "user_id": "xxx",
    "name": "User Name",
    "bound_at": "2026-01-01T00:00:00Z"
  }
}
```

## Access Control

DM and group access are controlled by independent policies:

```json
{
  "dmPolicy": "owner",
  "dmAllowFrom": ["user_id_1"],
  "dmWelcomeMessage": "",
  "groupPolicy": "allowlist",
  "groups": {},
  "voiceTranscription": "auto",
  "whisperModel": ""
}
```

**Private DM (dmPolicy):**
1. Owner? → always allowed
2. `dmPolicy` = `open`? → anyone can DM
3. `dmPolicy` = `owner`? → only owner can DM
4. `dmPolicy` = `allowlist`? → check `dmAllowFrom` list; not in list → dropped
5. `dmPolicy` = `pairing`? → unknown sender is recorded in `dm-pairing.json`, owner is notified via C4 and direct Zalo DM, and access waits for approval

**Group message (groupPolicy):**
1. `groupPolicy` = `disabled`? → all group messages dropped (including owner)
2. `groupPolicy` = `open`? → respond from any group
3. `groupPolicy` = `allowlist`? → only configured groups; unlisted groups → dropped, except messages from the owner
4. Per-group `allowFrom` set? → only listed senders pass (owner always bypasses)
5. `allowFrom: ["*"]` → all group members allowed

**Key points:**
- Owner bypasses allowlist checks only; `groupPolicy: disabled` blocks all group messages, including from owner
- `dmPolicy` and `groupPolicy` are fully independent — changing one never affects the other
- No user-level whitelist for groups; use per-group `allowFrom` to restrict senders
- `dmPolicy: pairing` lets the owner approve or deny pending DM requests by replying with exact `approve` or `deny` messages in their Zalo DM; use `approve <user_id>` or `deny <user_id>` when multiple requests are pending. The admin CLI remains the fallback path.

### Groups Config Format

Groups are stored in a map keyed by group chat id:

```json
{
  "groupPolicy": "allowlist",
  "groups": {
    "123456789": {
      "name": "Team Chat",
      "allowFrom": ["*"],
      "historyLimit": 5,
      "added_at": "2026-01-01T00:00:00Z"
    }
  }
}
```

- `allowFrom`: List of user IDs. `["*"]` = all group members allowed. Empty/absent = all allowed.
- `historyLimit`: Per-group context message limit (overrides `message.context_messages`)

## Admin CLI

Manage bot configuration via `admin.js`:

```bash
ADM="node ~/zylos/.claude/skills/zalo/scripts/admin.js"

# General
$ADM show                                    # Show full config (token masked)
$ADM show-owner                              # Show current owner
$ADM doctor                                  # Run token, delivery, webhook, owner, and permission checks
$ADM help                                    # Show all commands

# DM Access Control
$ADM set-dm-policy <open|allowlist|owner|pairing> # Set DM policy
$ADM list-dm-allow                            # Show DM policy + allowFrom list
$ADM add-dm-allow <user_id>                   # Add user to dmAllowFrom
$ADM remove-dm-allow <user_id>                # Remove user from dmAllowFrom
$ADM dm-pending                               # List pending pairing requests
$ADM dm-approve <user_id>                     # Approve pending DM access
$ADM dm-deny <user_id> [reason]               # Deny pending DM access
$ADM set-dm-welcome <message>                 # Set first-contact DM welcome
$ADM show-dm-welcome                          # Show first-contact DM welcome
$ADM clear-dm-welcome                         # Disable first-contact DM welcome

# Group Access Control
$ADM set-group-policy <open|allowlist|disabled>      # Set group policy
$ADM list-groups                              # List configured groups (policy, allowFrom, historyLimit)
$ADM add-group <chat_id> <name>               # Add a group (allowFrom defaults to anyone)
$ADM remove-group <chat_id>                   # Remove a group from config
$ADM set-group-allowfrom <chat_id> <id1,id2,...|*>   # Restrict senders ("*" = anyone)
$ADM set-group-history-limit <chat_id> <n>    # Per-group context limit (positive integer)

# Bot Settings
$ADM set-delivery <polling|webhook>           # Switch delivery mode
```

After changes, restart: `pm2 restart zylos-zalo`

## Group Context

When responding in groups, the bot includes recent message context so Claude
understands the conversation. Context is retrieved from logged messages since
the last response.

Configuration in `config.json`:
```json
{
  "message": {
    "context_messages": 10
  }
}
```

Chat logs rotate at `logging.maxLogBytes` (default 512 KB). Inbound media is
deleted after `retention.mediaMaxAgeDays` (default 7 days), with cleanup at
startup and every 6 hours.

Outbound `scripts/send.js` prints a parseable receipt line to stdout after
each send attempt:

```text
RECEIPT {"status":"sent","type":"text","chatId":"...","correlationId":"...","messageIds":["..."],"ts":"..."}
```

Message logs are stored in `~/zylos/components/zalo/logs/<chat_id>.log`.
