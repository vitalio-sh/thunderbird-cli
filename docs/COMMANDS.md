# CLI Command Reference

All 46 commands in the `tb` CLI. For the quick tour, see the [main README](../README.md). For AI-agent-focused usage, see [CLAUDE.md](CLAUDE.md).

## Global Options

```bash
tb [command] [options]
  -f, --format <type>      # json (default) | compact | table
  --fields <csv>           # comma-separated fields to include
  --compact                # strip null values
  --max-body <chars>       # truncate message bodies
  --timeout <ms>           # request timeout (default: 30000)
```

## Connection & Status

```bash
tb health                  # check bridge + extension status
tb bridge-status           # bridge-only status (works without extension)
```

## Accounts & Identities

```bash
tb accounts                # list all email accounts
tb account <accountId>     # get account details
tb identities              # list all identities (for --from)
```

## Folders

```bash
tb folders <accountId>                    # list folders for account
tb folders --all                          # list all folders across all accounts
tb folder-info <folderId>                 # folder details with message counts
tb folder-create <parentFolderId> <name>  # create subfolder
tb folder-rename <folderId> <newName>     # rename folder
tb folder-delete <folderId> --confirm     # delete folder (requires --confirm)
tb folder-move <folderId> <parentFolderId>  # move folder under a new parent
tb folder-mark-read <folderId>            # mark every unread message read, in one request
                                          # (bulk mark-read stops at --limit, one request per message)
```

## Stats & Overview

```bash
tb stats                   # global overview (accounts, unread, totals)
tb stats <accountId>       # per-account stats
tb stats --folders         # include per-folder breakdown
```

## Search

```bash
tb search <query> [options]
  -a, --account <id>       # limit to account
  --folder <id>            # limit to folder
  --from <address>         # filter by sender: full address, or part of the name or address ("ebay.com")
  --to <address>           # filter by recipient (To/Cc/Bcc), same matching as --from
  --subject <text>         # filter by subject
  --unread                 # unread only
  --flagged                # flagged/starred only
  --tag <tag>              # filter by tag
  --since <date>           # from date (ISO or relative: 7d, 2w, 3m, today, yesterday)
  --until <date>           # to date
  --has-attachment         # only messages with attachments
  --size-min <bytes>       # minimum message size
  --size-max <bytes>       # maximum message size
  --include-junk           # include junk (excluded by default)
  --body-only              # scan message bodies instead of the full-text index (slower)
  -l, --limit <n>          # max results (default: 25)
```

The text query uses Thunderbird's full-text index (subject, body and author), which is fast on
large mailboxes but needs **Settings → General → Enable Global Search and Indexer** turned on.
`--body-only` scans message bodies directly and can time out on big folders. A timeout is
always reported as an error with code `TIMEOUT` — never as zero results.

Thunderbird matches the address in `--from`/`--to` only in full. Anything else, such as a
name, a domain or part of an address (`aws`, `ebay.com`, `@ebay.com`, `billing@`), is matched
by the add-on instead, as a case-insensitive substring of the header. On a big mailbox that is
slower, so add `--folder` or `--since` to narrow it.

## List Messages

```bash
tb list <folderId> [options]
  --unread                 # unread only
  --flagged                # flagged only
  --offset <n>             # skip first N (pagination)
  --sort <field>           # date | from | subject | size
  --sort-order <dir>       # asc | desc
  -l, --limit <n>          # max results (default: 25)
```

## Read Messages

```bash
tb read <messageId>                   # default: headers + text body + attachments (no HTML)
tb read <messageId> --headers         # headers only (cheapest)
tb read <messageId> --full            # include HTML body
tb read <messageId> --raw             # raw RFC822
tb read <messageId> --body-only       # just text, no JSON wrapper
tb read <messageId> --check-download  # check download state

tb read-batch <id1,id2,id3>           # read multiple messages at once
tb thread <messageId>                 # full conversation thread
tb display <messageId>                # open the message in Thunderbird's UI
tb display <messageId> --where tab    # tab | window (default: the user's preference)
```

For HTML-only mail (newsletters, feed items), `parts.text` is converted from the HTML and
`parts.textFromHtml` is `true`. The conversion drops scripts, styles, elements hidden with
inline styles or the `hidden` attribute, and invisible characters, and keeps link targets as
`<https://…>`. Text hidden only by a stylesheet class can still come through.

Each thread entry carries `threadMatch`: `"references"` when it was found through the
`References` / `In-Reply-To` headers, or `"subject"` when it was only matched by identical
normalized subject (later replies that don't reference the message yet). Subject matches are a
heuristic — treat them with more suspicion.

## Recent / Timeline

```bash
tb recent [options]
  --hours <n>              # lookback period (default: 24)
  --unread                 # unread only
  --account <id>           # filter by account
  -l, --limit <n>          # max results (default: 50)
```

## Move, Copy, Delete, Archive

```bash
tb move <messageIds> <folderId>               # move (comma-separated IDs)
tb copy <messageIds> <folderId>               # copy
tb delete <messageIds>                        # delete (to trash)
tb delete <messageIds> --permanent --confirm  # permanent delete
tb archive <messageIds>                       # archive
```

## Mark & Tags

```bash
tb mark <messageIds> --read           # mark read (supports batch)
tb mark <messageIds> --unread         # mark unread
tb mark <messageIds> --flagged        # flag/star
tb mark <messageIds> --unflagged      # unflag
tb mark <messageIds> --junk           # mark junk
tb mark <messageIds> --not-junk       # mark not junk

tb tags                               # list available tags
tb tag <messageId> <tagKey>           # add tag
tb tag <messageId> <tagKey> --remove  # remove tag
tb tag-create <key> <label> <color>   # create new tag
tb tag-update <key> <label> [--color <hex>]  # rename a tag, optionally recolor it
tb tag-delete <key> --confirm         # delete a tag (requires --confirm)
```

Tags and address books are profile-wide, not per account. With [account access](#account-access)
limited, the tag and contact writes still work while at least one selected account exists, and
are refused with `ACCESS_DENIED` when the setting is invalid or selects nothing.

## Compose, Reply, Forward

Default mode is **draft** (saves to Drafts folder without opening UI). `--send` works only if the user
ticked **Allow agents to send email directly** in the add-on's options; otherwise it fails with
`SEND_DISABLED` and nothing is created.

```bash
tb compose [options]
  --to <address>           # required, comma-separated for multiple
  --cc <address>           # CC
  --bcc <address>          # BCC
  --subject <text>         # subject line
  --body <text>            # message body (inline)
  --body-file <path>       # read body from file
  --html                   # treat body as HTML
  --from <identity>        # sender: identity email address or ID (see: tb identities)
  --priority <level>       # highest | high | normal | low | lowest
  --attach <name>          # file NAME from the attachments folder (repeatable)
  --draft                  # save as draft (default)
  --open                   # open in Thunderbird compose window
  --send                   # send immediately

tb reply <messageId> [options]
  --body <text>            # reply text
  --body-file <path>       # read from file
  --all                    # reply to all
  --html                   # body is HTML (keeps the quoted original)
  --attach <name>          # repeatable
  --draft / --open / --send

tb forward <messageId> [options]
  --to <address>           # required
  --body <text>            # additional text
  --inline                 # native inline forward; default: attached message
  --attach <name>          # repeatable; preserves native forwarding attachments
  --draft / --open / --send
```

`tb forward --inline` keeps Thunderbird's quoted message and attachments. `--body`
adds plain text above the quotation, preserving line breaks. Without `--inline`,
the original message is forwarded as an attachment. Both modes default to a draft.
If note insertion or attachment preparation fails, the compose window stays open
for inspection; the command does not save or send it.

### Sending attachments (safe folder)

Files can only be attached from **one folder**: `TB_ATTACH_DIR`, default `~/thunderbird-cli-attachments`.
Put the files you want to send there, then pass their **names** (not paths):

```bash
tb attachable                                       # list files available to attach
tb compose --to a@example.org --body "Report attached" --attach report.pdf
```

Paths, `..`, dotfiles, symlinks and subfolders are refused, so an agent cannot attach anything
else on the drive (e.g. `~/.ssh/id_rsa`). Max 20 files, 25 MiB in total.

## Attachments

```bash
tb attachments <messageId>                                     # list attachments
tb attachment-download <messageId> <partName> --output <path>  # download one
tb attachment-download <messageId> --all --output-dir <dir>    # download all
```

## Fetch & Sync

```bash
tb fetch <messageId>                      # force download from IMAP
tb fetch --folder <folderId> --limit <n>  # batch fetch
tb download-status <messageId>            # check: full | headers_only

tb sync-status <folderId>                 # current folder counts (not IMAP sync progress)
# `tb sync` returns an error: the WebExtension API cannot trigger IMAP sync.
# Use Thunderbird's Get Messages instead.
```

## Contacts

```bash
tb contacts                               # list all contacts
tb contacts --book <bookId> --limit <n>   # filter by address book
tb contacts-search <query>                # search contacts
tb contact <contactId>                    # contact details

tb contact-create --email a@b.c --first Ann --last Lee      # into the first writable book
tb contact-create --book <bookId> --display-name "Ann Lee"
tb contact-create --property NickName=Annie                 # any Thunderbird property, repeatable
tb contact-create --vcard "$(cat ann.vcf)"                  # from a vCard
tb contact-update <contactId> --last Lee-Smith              # same options; other properties kept
tb contact-delete <id1,id2> --confirm                       # up to 50 IDs (requires --confirm)
```

## Bulk Operations

```bash
tb bulk mark-read <folderId> [-l <n>]                             # mark all read
tb bulk move <from> <to> [--older-than <days>] [--from <addr>] [--subject <pat>]
tb bulk delete <folderId> --confirm [--older-than <days>] [--from <addr>]
tb bulk tag <folderId> <tagKey> [--older-than <days>] [--from <addr>]
tb bulk fetch <folderId> [-l <n>]                                 # force IMAP download
```

## Account access

```bash
tb account-access    # { mode: "all" | "selected" | "invalid", accounts: [...] } — set in the add-on's options
```

## Output Format

Message objects carry `date` (UTC, `…Z`) and `dateLocal` (Thunderbird's local time with offset, e.g. `2026-11-12T12:32:05+02:00`).
`tb compose --from` takes an identity email address or ID (`tb identities`).

All commands output JSON wrapped in a standard envelope:

```json
// Success
{ "ok": true, "data": { ... } }

// Error
{ "ok": false, "error": "Message not found", "code": "NOT_FOUND" }
```

### Token Optimization

```bash
# Field selection — only return what you need
tb search "invoice" --fields id,from,subject,date

# Body truncation — limit body size
tb read 123 --max-body 2000

# Compact mode — strip nulls and whitespace
tb stats --compact
```

## Environment Variables

| Variable | Default | Purpose |
|----------|---------|---------|
| `TB_BRIDGE_HOST` | `127.0.0.1` | Bridge host (`host.docker.internal` in Docker) |
| `TB_BRIDGE_PORT` | `7700` | Bridge HTTP port |
| `TB_AUTH_TOKEN` | (none) | Auth token for bridge |

Config file: `~/.config/thunderbird-cli/config.json`

## Error Codes

| Code | Meaning |
|------|---------|
| `BRIDGE_UNREACHABLE` | Bridge is not running |
| `EXTENSION_DISCONNECTED` | Thunderbird extension not connected |
| `TIMEOUT` | Request timed out (30s default) — the result is unknown, not empty |
| `NOT_FOUND` | Message/folder/account/contact not found |
| `ACCESS_DENIED` | Profile-wide write refused by the account-access setting |
| `INVALID_ARGS` | Bad arguments or missing `--confirm` |
| `THUNDERBIRD_ERROR` | Error from Thunderbird messenger API |
