# Security model

Mu is a local tool for one person. The service and the chat server listen only on 127.0.0.1. Within that, Mu decides who may do what from a **credential**, and how far an agent can reach depends on its CLI's sandbox.

## Credentials

The service identifies every caller by its credential, never by a `--from` option or a browser header.

- **You** (identity `user`) hold the credential in `user-token` in the data directory. Mu creates it at the first start, readable only by your user. The CLI sends it when no agent credential is set, and the browser receives it with the sign-in link. With it, you act as yourself or as a `manual` agent whose CLI you run.
- **A managed agent** gets a new credential for each turn, in a file named by `MU_TOKEN_FILE`, and Mu deletes the file when the turn ends. The credential is never in the environment, because a sandboxed process can read other processes' environments. An agent always acts as itself: a request that names another identity is refused.

## Pull request analysis

[PR analysis](pull-requests.md) has a narrower role than the team workers in the table below. Only the user imports a GitHub diff, selects an adapter or starts an analysis. The service calls the local `gh` with a fixed host and validated path components. It never checks out PR code. An analysis worker gets only its own run through `pr read` and `pr step` while its private turn is active. Its final reply goes to the user with mentions neutralized. A Mermaid diagram in an analysis goes through a deny-list in the service (HTML, links, images, `click`, `link`, `callback` and directives are refused). The list cannot follow Mermaid's grammar, so it is not the guarantee: the diagram is drawn in the same opaque visual frame with Mermaid's strict security level, and the frame removes every link and image from the drawn picture and refuses a middle click on a link. It cannot join Common or task rooms, post messages through the API, publish visuals or see other analyses.

Every worker starts in a new directory. **Use Claude Code only for changes you trust.** It runs without an OS sandbox, with the service user's permissions. The service limits what its analysis credential can do, but this does not isolate the process from the host. Codex and pi run without configured extra writable roots. Both can read many local files. Codex runs with escalation disabled and has network access. Pi can reach configured local ports. These controls cannot guarantee that a model ignores malicious instructions in code. Choose whether to send the diff to your model provider and whether to trust the input in that environment.

## Who may do what

| Action | You | Lead | Worker |
| --- | --- | --- | --- |
| Send messages | as yourself or a manual agent | as itself | as itself |
| Create agents | yes | yes; a pi or Codex lead only agents of its own CLI inside its own workspace | no |
| Change an agent's adapter or directory | yes | no | no |
| Update status and assignment text | any agent | itself and workers | itself |
| Stop agents | any agent | workers without other unverified tasks | no |
| Create tasks, edit them, assign workers, mark them ready | yes | yes, in its conversations | no |
| Verify a task | yes | no | no |
| Retire a verified task's workers | no | yes | no |
| Add "Waiting for you" cards | no | yes | no |
| Remove "Waiting for you" cards | yes (dismiss) | yes | no |
| Set reminders | no | yes | no |
| Change and cancel reminders | yes | yes | no |
| Change focus-list cards | yes | yes | no |
| Read conversations, rooms and tasks | all | its conversations | its conversations |
| Ask for the full context of a message | yes | no | no |
| Write a visual, and change one it wrote | as a manual agent | yes | yes |
| Read a visual | all | of its conversations | of its conversations |
| Comment on a visual, and read drafts or their count | yes | no | no |
| Read the sent comments on a visual | all | of its conversations | of its conversations |
| Answer the questions of a visual, and read unsent answers or their count | yes | no | no |
| Read the sent answers of a visual | all | of its conversations | of its conversations |
| See other agents' assignments, errors and usage | all | from its conversations | from its conversations |
| Read the whole state and the event stream | yes | no | no |
| Read agent transcripts | yes | no | no |
| Run `init` | yes | yes, without `--accept` and `--adopt` | no |
| Restart the service (launchd only) | yes | yes | no |

An agent reads a message's full context with the message, so only where it reads that message. When you ask for the full context of a message in a conversation that its explaining agent is not a member of, such as a retired worker's private chat, which the lead explains, the explanation's prompt gives that agent the message and the 12 before it: your request is what lets it read them. The explanation is kept with the message, where only the members of its conversation read it. Its prompt tells the agent so, and asks it to leave out what it knows from conversations that those members are not in: an agent that posted to a room from its turn in your private chat explains from that private session.

Private chats and rooms keep messages, history and model sessions apart in normal use. They are not a secrecy boundary between processes on your machine: you can read every conversation, and an agent that escapes its CLI's restrictions could too.

## How strong the isolation is

**pi** runs in a Seatbelt sandbox with no route to Mu's TCP port; it reaches Mu only through its own socket. It cannot read your credential, so a pi agent can act only as itself, even with a credential it found. See [pi](harnesses.md#pi).

**Codex** runs with a Mu permission profile in which the data directory is unreadable, except the agent's own credential file. It can reach Mu's TCP port, but it cannot read your credential or another agent's. A command that Codex's reviewer lets out of the sandbox keeps these denies but can write everywhere else, so for such a command the reviewer is the boundary. See [Codex](harnesses.md#codex).

**Claude Code** and custom adapters run without a sandbox, with your user's permissions. In auto mode, a Claude agent that deliberately reads your credential or another agent's environment can act as that identity. Claude Code's permission rules stop ordinary and accidental attempts, but they are not an isolation boundary.

For untrusted input, such as code or issues from strangers, use a pi agent, or a Codex agent with escalation turned off (`approval_policy="never"` in `cliArgs.codex`, which applies to every Codex agent).

### What sandboxed agents can read

pi and Codex agents can read most of the file system, but not:

- Mu's data directory: the database, the credentials, the other agents' pi directories (each agent's own credential and socket excepted);
- the home's `memory/` directory, except `memory/lead/` for a Codex or pi lead;
- the state of Claude Code and Codex (`~/.claude`, `~/.claude.json`, `/tmp/claude-<uid>`, `~/.codex`) and pi's sessions, which hold transcripts and prompts. A Codex agent can read, but not write, the part of these that holds the Codex program, such as `~/.codex/packages` for Codex's standalone installer, because Codex runs its own executable again inside the sandbox; a command that the reviewer lets out of the sandbox cannot read it;
- the profile directories of common browsers, where the dashboard keeps its credential.

A pi agent can read the metadata, such as the modification time and the number of entries, of the directories on the way to its own pi directory (the data directory and its `pi` directory), and a pi lead that of `memory/`, but not list them: pi resolves the real path of its files, which reads the metadata of each directory on the way. A pi agent cannot tell whether a name it cannot read exists either: every lookup in these places answers "Operation not permitted", also under the second spelling that macOS gives these paths on the Data volume (`/System/Volumes/Data/Users/...`), which the profile denies as well. A Mu home, data directory or home directory configured in that spelling is protected the same way: Mu uses the usual spelling for it. Codex builds its own sandbox from the permission entries Mu gives it, and Mu does not control the details of how it enforces them.

They can read the home's `skills/`, `projects.md` and `config.json`, but not write them. They can also read other processes' environments and command lines, so Mu never puts a credential or a prompt in an environment. A running `say` or `spawn --task` shows its text on its command line; `say --file` avoids that.

Mu refuses a Codex or pi agent whose working directory is inside the Mu home, and a writable root inside the home or around it.

### The home and the role files

The role files are the instructions of every agent, including unsandboxed ones. Sandboxed agents cannot write them. The worker role file tells Claude workers never to write the home or read its memory, but nothing enforces that for Claude Code. When a role file changes, Mu posts a notice in the common chat (see [Configuration](configuration.md#upgrade-the-role-files)); a notice you did not cause deserves a look.

## Visuals

A [visual](visuals.md) is written by an agent and shown in the dashboard, and an agent may have read untrusted text. The dashboard therefore treats a visual's content as hostile:

- Agents send Markdown, never script. Raw HTML is reduced to an allow-list; a rich block such as a diagram is text that Mu's own renderer draws.
- An animated explainer is data too: named parts on a grid, and steps made of a fixed list of actions. Mu draws the shapes and sets every label and caption as text, and the animation library gets numbers, never the agent's text. The service plays every step when the visual is written and refuses what is outside those lists.
- The content is drawn in a sandboxed frame with an opaque origin: it has no credential, no storage, no network and no `eval`, and it cannot navigate the dashboard or itself to another site.
- The dashboard draws the title, the author, the versions and the section list itself, and checks every message the frame sends. A link opens only after you saw its address and clicked **Open**, and only as a web or mail address.
- The comment field, the comment list and the send buttons are the dashboard's too. The frame reports only what you selected; the dashboard shows that quote before you send, and a comment is sent by your click alone. The message that carries your comments can start one agent only, the visual's author: a quote and a title are written so that no `@name` in them counts as a mention.
- The light on what the author works on is drawn by the frame, at the places that the dashboard names. They are the places of your own sent comments, which the frame already has for the marks; which comments are in work is decided by the service and the dashboard, and a frame that drew the light elsewhere would change nothing that is sent or stored.
- The controls of a question are drawn in the frame, so the frame can report an answer that you did not give. It cannot send one: the dashboard stores each reported answer with the service and lists it under **Your answers**, outside the frame, and only your click on **Send answers** there sends the list. The service refuses the send when the stored answers differ from the list you saw, and the dashboard sends nothing when a line of the list changed in the 1.5 seconds before your click: it marks the line, and you read it and click again. Labels and option texts are the agent's and are written into the message so that no `@name` in them counts as a mention.
- A code change to review is the text of `git diff`, which the service reads into files and lines when the visual is written. The frame sets every path and line as text. A comment on a line names the file, the side and the number, and the service checks them against the change of the section that you saw. A character that is not drawn in a line of code is shown as its code point instead of refused, because a change under review may carry one to deceive a reviewer; the quote and the message then hold the code point, which you saw.
- A section can depend on your answers. Which sections your answers show is yours, like the answers: the author learns it only from the answers that you send, and the message about a comment never says what an unsent answer hides. The frame never gets the text of a section that your answers hide, so it can neither show the section nor answer its questions.
- Your feedback holds no text that you could not see. Characters that are not drawn, such as zero-width, direction and tag characters, can hide an instruction that a model reads. The service refuses them in a comment, in the selected text, in an answer, and in the title, the questions and the explainers of a visual, and names the character.
- The service answers the frame's requests for its own script and style files from any origin; they hold no data. Every API request keeps the credential and origin checks.

A flaw in a rendering library would give script inside that frame, which can read the visual it shows and draw inside its own rectangle, and nothing more. The decisions are in [Architecture](architecture.md#visuals).

## Images in messages

[Pictures in messages](dashboard.md#chat) come from you or from an agent, so Mu treats their bytes as untrusted:

- Mu reads the format from the bytes and uses only PNG, JPEG, GIF and WebP stills, of at most 8 MiB and 8000 pixels on a side, as images. Every other file, including SVG, is a generic attachment and never goes to an image decoder in the dashboard.
- The API serves a picture with exactly the type that Mu read, with `nosniff`, and with a policy that allows nothing and sandboxes the response. A browser that opens a picture's URL directly cannot be made to run it as a page.
- Only members of the message's conversation, and you, can fetch a picture. The dashboard fetches it with your credential and shows it from a `blob:` URL of its own.
- An agent gets the pictures of its own turn only. Codex and pi read them from files that exist only for the turn, in places that other agents' sandboxes cannot read; a service that was killed during a turn removes them when it starts again. See [Architecture](architecture.md#images-in-messages). Like the prompt text, each picture also stays in the session file of the agent's CLI, which Mu does not control: Claude Code keeps a scaled copy, Codex the picture itself.

## Uploaded files

The dashboard accepts any file up to 20 MiB, and a message can carry up to ten files and four supported still images. Pending uploads are limited to 50 files and 200 MiB in total. Staged files older than an hour are removed before a new upload is checked against those limits; startup clears any staged files that remain. The original name is checked for hidden characters and paths, shown only as text, and never becomes part of the stored path. Mu writes bytes beneath `uploads/` using a random name, mode 0600, and directories with mode 0700. Messages give the receiving agent the absolute path and display name. Attaching moves staged files into the dated upload directory.

The file endpoint checks the caller's conversation membership and always sends `application/octet-stream` with `Content-Disposition: attachment`, `nosniff` and a sandbox policy. The dashboard downloads through an authenticated request. It does not open the uploaded bytes as a page.

Codex and pi are denied the whole data directory, so they receive the path but cannot read it with the current sandbox. A read-only exception for `data/uploads/` would let every Codex or pi agent list and read uploads from every conversation, including private conversations where it is not a member. Mu does not change the user's sandbox configuration. Instead, the prompt names `file --message ID --index N --out FILE`; that command downloads through the membership-checked file endpoint, so an agent can save only files from conversations it can read. A member can explicitly share an existing upload with another conversation by attaching it to a new message with `say --attach-from MESSAGE_ID[:INDEX]`. Mu checks the sender's access to the source message and reuses the upload reference without copying bytes; members of the target conversation can then fetch it through the new message. A message cannot be edited to revoke that share, and a member of the target conversation can forward it again to another conversation they can write to. Claude and unsandboxed adapters can also read the absolute path under the service user's OS permissions.

## Local file links

A path in a message can be clicked in the dashboard, and the click makes the service run `open` as you, outside any agent's sandbox. Agents write the messages, so a path is an agent's suggestion and the service treats it as one:

- The endpoints take the user credential and an `Origin` of the dashboard, so no agent credential gets through. The `Origin` check keeps the CLI and scripts from opening a file by accident; it is not a boundary against a client that holds the user credential, which can send any origin and already has full authority. An agent can still write a path; it cannot press the button.
- The service judges the path again at each click and never trusts what the page says: absolute path only, no control or formatting characters, resolved to its real path, an existing file or folder, no `open` option can be injected, no shell is involved.
- Name clicks open only folders without an extension and non-executable files of a closed list of display-only types. Anything that could run code, including every script type, application and package, disk image, link file, web page and macro document, can only be revealed in Finder, which selects it and runs nothing.
- A file that an agent can write must not choose what runs: it can be swapped for a link to an application, carry a binding to Terminal in its extended attributes, or be made executable after the check. So Mu opens it with `open -a` and the application that the type has by default, read for a probe of Mu's own, never for the file, and only from an applications folder; and it hands the application a hard link that Mu made to the file it checked, because editors open a folder as a project and the path could be made a folder in time. A folder is shown by revealing its first item. See [Architecture](architecture.md#local-file-links).
- A message cannot make the service stall: paths are looked up in bounded number and time, without blocking the event loop.
- What remains is what a double click in Finder would do with a file of a listed type: the default viewer parses bytes that an agent may have written. A path outside the agent's workspace is no safer than one inside; the chip is a convenience for the files you would open anyway.
- The feature is off on systems other than macOS.

## HTML attachments

An [HTML attachment](dashboard.md#chat) is a page an agent wrote, with its own script, so the dashboard treats it as hostile code:

- It runs only after you click **Run**, in a sandboxed frame with an opaque origin: it has no credential, storage or cookies, cannot read the dashboard or Mu's API, and cannot open popups, submit forms or navigate the dashboard.
- Its policy allows no requests: no fetch, sockets or beacons, and no image, style, font or script from another address. Its own media are `data:` URLs.
- The dashboard draws the title, the author and the controls outside the frame, and takes from the frame only a request for its page and a height, which it bounds.
- It may play sound once you click **Run**; the browser's autoplay rule is lifted for the frame, and nothing else is.
- It gets the keyboard only when you click it. A page that takes the keyboard by itself is stopped, and the focus returns to where you were typing.
- Only members of the message's conversation, and you, can read the page through the API.

Two channels stay open while a page runs, because no browser policy governs them: WebRTC, which can reach a STUN or TURN server on any host, and the name lookup and connection that the browser makes for a link hint or before it refuses a navigation to another host. A running page can therefore send what it holds, its own text and what you type into it after you gave it the keyboard, to a host it chooses. It holds nothing of Mu's. This was measured in Chrome, which runs the frame in a process of its own; other browsers were not measured. The decisions are in [Architecture](architecture.md#html-attachments).

## Model evals

A [model eval](evals.md) sends a case prompt to a model provider from a container, not from an agent. Only you can start one or read its results; agents get no eval API.

- Each case runs in a new container from an image that you built: read-only, with no host directory, no capabilities, a fixed unprivileged user and limits on processes, memory and CPU. The harness gets no tools, so a model answers from the prompt alone. Answer keys and scoring stay in the service and never run code from a reply.
- A container gets only the provider settings that the service's environment names for evaluations, `MU_EVAL_<NAME>` (for pi, `MU_EVAL_PI_<PROVIDER>_API_KEY`), and only those of the selected harness. The service's own keys and logins never reach it, and agent turns never get an `MU_EVAL_` variable. Docker passes each value by name, and a forwarded key that shows up in a reply or an error is replaced with `[redacted]`.
- The container can reach the network, so a private case's prompt goes to the provider of the selected model. Use a key that is scoped to evaluations.

## The chat server

The IRC server does not authenticate clients or nicknames. Mu therefore records only the messages that it sent itself and ignores everything that other IRC clients post. Any local process can read the common channel. Use the dashboard or the CLI to take part.

## The HTTP service

Every API request needs a credential. The service also rejects requests whose `Host` or `Origin` is not the local Mu address, against cross-site requests from web pages and DNS rebinding. The one exception is a `GET` of a file of the [visual frame](#visuals) or the [attachment frame](#html-attachments), which carries no data.

## Outbound requests

Mu itself makes one kind of outbound request: it downloads a model price list from GitHub to compute Codex spend. Set `pricing.enabled` to `false` to stop it; see [Spend](dashboard.md#spend). The agents' CLIs connect to their model providers as they normally do, and so do the CLIs in eval containers.
