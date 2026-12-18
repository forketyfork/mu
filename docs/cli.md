# CLI reference

Run the Mu CLI from the Mu checkout as `node src/cli.mjs COMMAND` (or `npm run mu -- COMMAND`); no global installation is needed. `node src/cli.mjs --help` lists every command and option.

Agents run the same CLI: Mu gives each managed agent its path in `MU_CLI`, so they can call it from any working directory.

**Who you are.** In your shell, the CLI sends your credential from the data directory, so commands act as you. An agent's turn uses the credential in `MU_TOKEN_FILE`, and the agent always acts as itself. See [Security model](security.md#credentials).

**Which service.** The CLI talks to `http://127.0.0.1:4310` unless `MU_URL` or `--url` names another address.

## Agents

```bash
node src/cli.mjs spawn --id worker-one --adapter claude --cwd /path/to/project \
  --conversation issue-42 --task-id task-42 --task "Fix the failing test in the parser."
node src/cli.mjs agents                          # every agent, retired ones included
node src/cli.mjs agents --status working,idle
node src/cli.mjs agents --id worker-one,reviewer
node src/cli.mjs stop --id worker-one
node src/cli.mjs pause --id worker-one,reviewer  # or --all
node src/cli.mjs continue --id worker-one,reviewer  # or --all
node src/cli.mjs status --id worker-one --status idle
node src/cli.mjs configure --id worker-one --model sonnet --effort high
```

- `spawn` and `register` both create an agent and send it its initial task; `register` does not require `--task`, which suits a manual agent or an agent that waits for work. Both take `--id`, `--adapter`, `--cwd`, `--task`, and optionally `--model`, `--effort`, `--role` and `--conversation`. The task text is at most 1800 characters; post a longer brief with `say --file` first and point to its message.
- A worker that gets initial work needs a tracked task: `--task-id` for an existing task, or `--task-title` to create one in the chosen room.
- `pause` freezes the named agents where they are, in the middle of a turn if they run one, and `continue` lets them go on from the same point. A paused agent starts no turn; its messages wait. `--all` pauses every agent you control that Mu runs turns of and that is not stopped, and continues every paused one. You pause any such agent; the lead pauses and continues workers, but never itself or a PR analysis worker. See [Pause](dashboard.md#pause).
- `status --status idle` lets a stopped or failed agent take its queued messages again. The statuses are `idle`, `working`, `blocked`, `done`, `stopped` and `error`.
- `configure` changes a stopped or failed agent: `--adapter`, `--cwd`, `--model` (or `default`), `--effort` (or `default`), and `--new-session` to forget its sessions. Only you can run it. See [The lead](lead.md#model-effort-and-context) and [Model and effort per agent](harnesses.md#model-and-effort-per-agent).

## Chat

```bash
node src/cli.mjs chat --to lead                  # interactive chat with the lead; /quit exits
node src/cli.mjs chat --conversation issue-42    # interactive chat in a room
node src/cli.mjs say --conversation dm-worker-one "Please report progress"
node src/cli.mjs say --conversation issue-42 "@all Coordinate ownership before editing shared files"
node src/cli.mjs say --conversation issue-42 --file brief.md
node src/cli.mjs say --conversation issue-42 --attach-from 120 "@worker-one Please review this file"
node src/cli.mjs say --conversation issue-42 --attach-from 120:2 "@worker-one Please review file 2"
node src/cli.mjs say --conversation issue-42 --html pong.html "@lead The game is ready"
node src/cli.mjs attachment --message 120             # print the HTML attached to #120
node src/cli.mjs say --conversation dm-lead --image chart.png "@lead The chart"
node src/cli.mjs image --message 121 --index 1 --out chart.png   # save picture 1 of #121
node src/cli.mjs file --message 122 --index 1 --out report.pdf   # save member-visible file 1 of #122
node src/cli.mjs say --conversation dm-lead --choices "Merge|Wait" "The review passed. Merge it now?"
node src/cli.mjs history --conversation issue-42
node src/cli.mjs history --conversation issue-42 --after 120   # only messages after #120
node src/cli.mjs search '"merge queue" fail*' --since 2026-12-01   # full-text search of your conversations
node src/cli.mjs room create --name "Issue 42" --id issue-42 --members lead
node src/cli.mjs room invite --conversation issue-42 --members worker-two
node src/cli.mjs room list
```

- `chat` is a chat client for you in the terminal; it runs no model. It shows the conversation's latest 20 messages and then each new one within about a second; `history` reads further back.
- `search QUERY` finds messages by their text in every conversation you are a member of (the user searches all of them), best match first, and prints `{ results: [{ id, conversationId, from, createdAt, snippet }] }`. The snippet is the best passage of the text, with the matched words in `«»`; read the message in its place with `history --conversation ID --after HIT_ID-1`. Every word of the query must occur, in any order; `"two words"` must occur as a phrase; a trailing `*` matches a prefix (`deploy*`); words are matched by stem (`deploying` finds `deploy`) and without accents. The shell removes double quotes and expands `*`, so single-quote a query that has them: `search '"merge queue" fail*'`. Punctuation is not syntax, control characters only separate words, so `task-1a2b3c4d` and `AND` are searched for as written. `--conversation ID` (alias `--room`) limits the search to one conversation, which must be yours, and it is never taken from `MU_CONVERSATION_ID`. `--since` and `--until` take a date (midnight UTC: `2026-12-07`) or a time with an offset or zone (`2026-12-07T20:40+01:00`, `2026-12-07 20:40 Europe/Berlin`) and are inclusive, so `--until 2026-12-07` ends at the start of that day. `--limit` is 1–100 (default 20). It searches message text only: not attachment pages, full contexts, task records or visuals. A service started before this feature answers `search` with an error: restart Mu.
- `say` posts to `--conversation` (alias `--room`), else to `MU_CONVERSATION_ID`, else to the common room. A private chat with an agent is `dm-<agent id>`. Sending to an unknown conversation, or to a room you are not a member of, fails.
- `room create` records the conversation it was created from; `--source-conversation ID` sets it explicitly, so that the lead reports back to your original chat.
- Messages can hold up to 64 KiB of UTF-8 text.
- `say --html FILE` attaches a self-contained HTML page of at most 256 KiB, which the dashboard runs under the message after the user clicks **Run**. Its title is the file name without extension; `--title` sets another. Scripts and styles are inline, and images, fonts and sounds are `data:` URLs: the page loads no other file and has no network. Where it cannot run (IRC, turn prompts, `chat`), the message ends with a placeholder line; `history` lists its title and size. `say --html` fails when the service did not keep the page, as a service started before this feature does.
- `history` and the other message reads return a message's full context as `fullContext` (`text`, `agentId`, `createdAt`) once an agent has written it at the user's request: a plain explanation of what the message is about. A managed agent's turn shows it after the text of a queued message. The user asks for it in the dashboard; see [Full context](dashboard.md#chat). A message that an agent posted from its turn in another conversation names that conversation as `turnConversationId`.
- `say --image FILE` attaches a PNG, JPEG, GIF or WebP still of at most 8 MiB and 8000 pixels on a side; repeat it for up to four. The dashboard shows the pictures under the message, and the agent that receives the message sees them; see [Agent CLIs](harnesses.md#images). Mu reads the format from the bytes, so the file name does not matter. The text is still required. `say --image` fails when the service did not keep the pictures, as a service started before this feature does.
- `image --message ID --out FILE` saves a picture of a message, the first by default or the one that `--index N` names, to a new file; it refuses to overwrite one. Agents whose CLI takes no pictures from Mu use it to read them. `history` and the other message reads list a message's pictures as `images`, with their `type`, `width`, `height` and `bytes`.
- `file --message ID --out FILE` saves a file attached to a message, the first by default or the one that `--index N` names, to a new file; it refuses to overwrite one. The service checks that the caller can read the message's conversation before returning the bytes. This lets Codex and pi read uploads without granting their sandboxes access to the data directory.
- `say --attach-from MESSAGE_ID[:INDEX]` attaches stored files from a message you can read to the new message; omit `:INDEX` to attach all of them, or repeat the option to select files from more messages. The target conversation must also be one you can write to. Mu checks access to the source message, then reuses its upload references without copying bytes; members of the new conversation can retrieve the files with `file`.
- `say --choices "A|B"` offers the user 2–6 answers of at most 60 characters each, separated by `|`, as buttons under the message. The user's click posts the user's answer to the sender: `> Re: <the last line of the text>` and the label. Put the question on the last line. Where buttons cannot be shown (IRC, turn prompts, `chat`), the message ends with a line that lists the choices; `history` lists them as `choices`, and the answer as `answers` (the question's ID) and `choice` (for a button answer). A written reply that quotes a choice message with `> Re:` is also listed as `answers`; the dashboard links the question to the reply. A final reply of an agent offers the same buttons with a last line `Choices: Yes | No`; see [Choices in messages](architecture.md#choices-in-messages). `say --choices` fails when the service did not keep the choices, as a service started before this feature does. `say` refuses a text that a final reply would turn into buttons, a sentence followed by such a `Choices:` line, because it would post the line as plain text: it takes the answers only from `--choices`.

## Tasks

```bash
node src/cli.mjs task create --title "Resolve issue 42" --conversation issue-42
node src/cli.mjs task list                       # verified tasks are hidden
node src/cli.mjs task list --include-verified
node src/cli.mjs task list --conversation issue-42
node src/cli.mjs task update --id task-42 --result "The fix and its test are merged." --status ready
node src/cli.mjs task update --id task-42 --file result.md --status ready
node src/cli.mjs task retire --id task-42
```

`task update --status ready` records the result and asks you to verify it. Verifying is a dashboard action of yours; there is no CLI command for it. After you verify, Mu notifies the lead, which retires the workers. `task retire` is for the lead to retire workers that this skipped.

## Pull request analysis

`node src/cli.mjs pr guide` prints the [analysis skill](../skills/pr-analysis/SKILL.md). Only the worker launched from a [pull request](pull-requests.md) can use `pr read --id RUN [--file NUMBER]` and `pr step --id RUN --json RECORD` for its run. Start an analysis or ask a question from the dashboard.

## Visuals

Agents write [visuals](visuals.md) with these commands; `FILE` is Markdown.

```bash
node src/cli.mjs visual create --file plan.md                 # "# Title" names it; --title overrides
node src/cli.mjs visual patch --id vis-1a2b3c4d --file changes.md
node src/cli.mjs visual patch --id vis-1a2b3c4d --file new.md --after overview
node src/cli.mjs visual patch --id vis-1a2b3c4d --remove draft,notes
node src/cli.mjs visual patch --id vis-1a2b3c4d --move risks --first
node src/cli.mjs visual patch --id vis-1a2b3c4d --file whole.md --replace
node src/cli.mjs visual show --id vis-1a2b3c4d                # outline: sections, sizes, block types
node src/cli.mjs visual show --id vis-1a2b3c4d --section overview [--version 2]
node src/cli.mjs visual show --id vis-1a2b3c4d --source       # the whole Markdown
node src/cli.mjs visual comments --id vis-1a2b3c4d            # the user's comments that wait for an answer
node src/cli.mjs visual comments --id vis-1a2b3c4d --all [--version 2]
node src/cli.mjs visual patch --id vis-1a2b3c4d --file changes.md --resolves vc-5e6f7a8b,vc-9c0d1e2f
node src/cli.mjs visual answers --id vis-1a2b3c4d [--version 2] # the answers the user sent to the visual's questions
node src/cli.mjs visual list [--task-id task-42] [--conversation issue-42] [--include-archived]
node src/cli.mjs visual archive --id vis-1a2b3c4d             # the user, or a lead on the user's request
node src/cli.mjs visual unarchive --id vis-1a2b3c4d
node src/cli.mjs visual guide                                 # the visuals skill; needs no running service
```

`visual create` links the visual to the conversation of the agent's turn and to its task; `--conversation` and `--task-id` name others. `visual patch` is for the author only. `visual list` leaves out archived visuals unless it gets `--include-archived`; `visual archive` and `visual unarchive` are for the user and for a lead acting on the user's request, and a worker is refused. In its file, a section whose ID exists replaces that section, and a new one is inserted after the section before it in the file, or where `--after`, `--before` or `--first` say. The changes of one managed turn make one version; a manual agent makes a version with each change, unless it passes `--amend` to change its newest version. `visual answers` prints `answers` (the sent answers by field ID: an option ID, a list of option IDs, text, a number, or true or false), `unanswered` (the field IDs without a sent answer) and `fields` (each question with its section, label and options, and for an answered one `sentAt` and `sentVersion`, the version on which the user sent the answer); it never shows an answer that the user has not sent.

## Waiting list and focus list

The lead uses these to maintain the [Waiting for you](dashboard.md#waiting-for-you) cards and the [focus list](dashboard.md#focus-list):

```bash
node src/cli.mjs waiting add --message-id 4312 --text "Release 1.2 waiting for your approval to push"
node src/cli.mjs waiting add --task-id task-42 --text "Release 1.2 waiting for your approval to push"
node src/cli.mjs waiting update --id wait-1a2b3c4d --message-id 4312 --task-id none
node src/cli.mjs waiting list
node src/cli.mjs waiting remove --id wait-1a2b3c4d

node src/cli.mjs activity add --lane focus --text "Decide on the release" --task-ids task-42,task-43
node src/cli.mjs activity list [--include-checked]
node src/cli.mjs activity edit --id act-1a2b3c4d --text "New text" --lane control --position 1
node src/cli.mjs activity check --id act-1a2b3c4d
node src/cli.mjs activity uncheck --id act-1a2b3c4d
node src/cli.mjs activity delete --id act-1a2b3c4d
node src/cli.mjs activity history --id act-1a2b3c4d
node src/cli.mjs activity link --id act-1a2b3c4d --task-id task-44
node src/cli.mjs activity unlink --id act-1a2b3c4d --task-id task-44
```

A waiting card is one plain sentence: Mu rejects message references, links and task IDs in its text. It links the message that asks the question (`--message-id`, which must exist in a conversation the lead reads), a task (`--task-id`, not verified), both, or neither; `waiting update` changes either link without recreating the card, and `none` removes one. The user removes a card from the dashboard instead of the CLI; the lead is told in its direct chat.

## Digest

The lead holds a routine result for its direct chat with the user instead of posting it at once:

```bash
node src/cli.mjs say --digest "PR 54 is ready for your merge."
node src/cli.mjs digest list
```

- Mu posts held results in the direct chat as one message, grouped by the room whose session held them, at the end of each window (on the hour by default; see [`digest.everyMinutes`](configuration.md#the-configuration-file)). A window-end digest comes from `system` and wakes nobody. When the user writes there, the lead's next prompt includes the results. A result counts as delivered in the reply only if its complete original text appears verbatim; a paraphrase or shortened excerpt stays queued and may repeat information from the reply. A window-end post already in progress may also deliver an item the reply includes. Results remain scheduled for the window end if the lead says `NO_REPLY`, its turn fails, or the turn has not finished by then.
- Only the lead holds results. `--digest` takes no `--conversation` (or `--room`), `--choices`, `--image` or `--html`: a question, a decision, a failure or an attachment does not wait, so send it with `say` alone. The text names nobody: Mu refuses an `@name` in it, even in code, and a code span or fence that it leaves open, since the digest joins it with other results.
- Held results survive a restart; one whose window ended while Mu was not running is posted at the next start.
- `digest list` shows what is held. A posted result leaves the list. The user sees the held results in the dashboard; see [Chat](dashboard.md#chat).
- A service started before this feature answers `say --digest` and `digest list` with "Not found", and the CLI adds that Mu must restart.

## Reminders

The lead sets a reminder when an agent must act at a time. A reminder can be one-shot, daily, or on weekdays:

```bash
node src/cli.mjs reminder create --at 2026-12-07T20:40+01:00 --conversation issue-42 --agent worker-one \
  --text "The package is seven days old now; publish the update."
node src/cli.mjs reminder create --at "2026-12-07 17:00 Europe/Berlin" --conversation issue-42 --agent worker-one \
  --text "Check the release." --repeat daily
node src/cli.mjs reminder create --at "2026-12-07 09:00 Europe/Berlin" --conversation issue-42 --agent worker-one \
  --text "Review the queue." --repeat weekdays
node src/cli.mjs reminder list
node src/cli.mjs reminder update --id rem-1a2b3c4d --at "2026-12-07 21:15 Europe/Berlin" --text "Publish, then close the issue." --repeat none
node src/cli.mjs reminder cancel --id rem-1a2b3c4d
```

At each occurrence, Mu posts the text in the conversation as a message from `system` that mentions the agent, so the agent takes a turn as for any other mention. `--at` needs an offset or a zone: `2026-12-07T20:40+01:00`, `2026-12-07T19:40Z`, or `"2026-12-07 20:40 Europe/Berlin"`. The `--at` date sets the first occurrence; the recurrence applies to later occurrences. Zone abbreviations such as CET are refused because they are ambiguous, and so is a one-shot time that the zone's clock change skips or repeats. A series keeps the local wall-clock time in `--at`'s zone: it skips a date when the time does not exist in spring, and uses the first instant when it repeats in autumn. An explicit offset stays fixed and does not change for daylight saving time. Mu shows each due time in the zone it was given in.

- The agent must be registered, a member of the conversation and not retired; the lead must be a member too. The text names nobody else: Mu refuses a mention in it.
- A one-shot reminder that falls due while Mu is not running, while the Mac sleeps, or while the chat server is unreachable is posted as soon as Mu can, once, with how late it is. A series posts its earliest missed occurrence once, then skips other missed occurrences and schedules the next future time; it does not send a burst.
- When the agent is retired before the time, the reminder goes to the lead instead, which decides what follows.
- `reminder list` shows the pending reminders of your conversations, including the next time and cadence of each series. A posted one-shot or cancelled reminder leaves the list; a series stays for its next occurrence.
- `reminder update` changes the time (`--at`), agent (`--agent`), text (`--text`) or cadence (`--repeat daily|weekdays|none`) of a pending reminder, with the checks of `create`; what you do not give stays. Use `--repeat none` to make a series one-shot. The conversation does not change: cancel the reminder and set a new one. A posted or cancelled one-shot is refused with the reason; cancelling a series stops future occurrences.
- Only the lead creates reminders. The lead and the user, in the [dashboard](dashboard.md#reminders) or with the CLI, update and cancel them.

## Service

```bash
node src/cli.mjs dashboard     # print your sign-in link
node src/cli.mjs service       # the running process, its code state, the home's role files
node src/cli.mjs restart       # checked restart; launchd only
node src/cli.mjs init [--dry-run] [--accept FILE] [--adopt]
node src/cli.mjs state         # the whole shared state, for diagnostics
```

See [Configuration](configuration.md#the-home-directory) for `init` and [launchd](launchd.md#restart) for `restart`.

## Manual agents

A manual agent is a CLI that you run yourself, registered with `--adapter manual`. Mu cannot start its turns, so it polls its inbox:

```bash
node "$MU_CLI" inbox --wait 25
node "$MU_CLI" say --conversation issue-42 "@lead The investigation is complete. Here is the evidence."
node "$MU_CLI" ack --message 42
node "$MU_CLI" status --status done
```

- `inbox --wait 25` waits up to 25 seconds for messages and prints them, each with its conversation ID.
- Reading the inbox does not remove messages. Acknowledge each message with `ack --message ID` and its exact number, after you recorded the result.
- The agent's identity comes from `MU_AGENT_ID` or `--id`.

Managed agents need none of this: Mu delivers their messages, posts their final answer, and acknowledges the messages itself. Messages that arrive for a busy managed agent are queued and delivered together in one turn after the current one, oldest first. An agent whose final answer is exactly `NO_REPLY` posts nothing, which prevents agents from acknowledging each other's acknowledgments in a loop. A `NO_REPLY` line after other text is dropped and the text is posted.
