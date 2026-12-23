# The dashboard

The dashboard is at `http://127.0.0.1:4310/`. Sign in once per browser with the link that Mu prints at start, or that `node src/cli.mjs dashboard` prints.

The left rail switches between the **workspace** (tasks and agents), **chat**, **Brag doc**, **Visuals**, [**Pull requests**](pull-requests.md) and [**Model evals**](evals.md). A badge on the chat icon counts unread messages from agents. **New agent** in the header starts an agent; you rarely need it, because the lead can start agents when you ask it in chat.

The page updates live. When the connection to Mu drops, the header shows **Updates disconnected**; the page reconnects by itself and catches up, also after Mu restarts.

## Reimagined

Turn on **Reimagined** in the top bar. On smaller windows look for the split window icon. Use the same switch to return to Classic. Tabs in this browser share your choice. Switching keeps the current conversation, unsent text and selected files. Reloading the page keeps the unsent text of every conversation in that tab, but not the files you selected; closing the tab discards both.

- **Today** shows what needs a reply, what you can verify and how much you have to read. Select a count to go straight to that work. The unread count opens the first conversation with unread messages in the list.
- **My list** puts decisions, focus and reminders together. **Tasks** and **Team** each give one part of the workspace the whole page. Select **Everything** to see them together.
- On wide screens, open a room or a private chat directly from the sidebar. **Draft** marks an unfinished message. On narrower screens, use **Conversations** in chat.
- Choose **Jump to…** or press **⌘ K** on a Mac or **Ctrl K** elsewhere. Type part of a name, a task ID or words from a reminder, decision or focus item. Use the arrow keys and Enter to open a result. Escape closes the menu.
- **Index** in chat shows related tasks and visuals and lists loaded messages, newest first. Filter to your own messages, files or choices, or search by words, sender, file name or message number. Select an entry to see it in context. Close the index for more writing space.

## The workspace

From top to bottom:

- **Summary blocks.** **Active agents** names the agents that are active. **In progress** links to unverified tasks whose agents are working. Blocked and failed workers keep their status on their agent cards; those states do not ask you to act. A task that needs your decision appears as a **Waiting for you** card with the action in plain words.
- **[Waiting for you](#waiting-for-you)**: decisions that block a task.
- **[Focus list](#focus-list)**: your own list of what is in progress.
- **[Reminders](#reminders)**: the messages Mu will post at a set time, while any is pending.
- **Tasks** and **agents**, as cards.

An **agent card** shows the agent's name and status, its CLI, model, reasoning effort (when Mu sets one), the size of its context and its spend. Its buttons open the agent's private chat and its [transcript](#transcripts), [pause](#pause) it, and stop it. While Mu retries a turn after a model gateway 5xx error (see [Operations](operations.md)), the card shows **Gateway retry N/39**. A stopped agent shows a resume button in place of the stop button, and a failed one shows both; resume sets the agent idle, so that it takes its queued messages. The text of its assignment is folded under **Task**. An agent's name glows and shimmers wherever it appears while that agent runs a turn.

### Pause

**Pause** on an agent card freezes the agent where it is, and **Continue** lets it go on from the same point, in the same turn. **Pause all** at the top pauses every agent whose turns Mu runs, the lead included; **Continue** beside it appears while any agent is paused, with the number of agents it would let go on; in a narrow window only its tooltip says the number. Both show while some agents are paused and others are not. A paused card shows **Paused** beside its status, which still says what the agent was doing.

- A paused agent makes no model call and starts no tool call. A command it had already started, such as a test run or a push, keeps running. Under Claude Code it finishes, and the agent reads its result after Continue. Under Codex and pi, a command that prints a lot stops when its output has no more room, and goes on after Continue.
- Messages to a paused agent wait in its inbox. When you write to one, Mu says that the message waits for Continue.
- The pause holds across a restart of Mu. A turn that was paused when Mu stopped runs again from its interrupted message after Continue.
- After a long pause a CLI may find that its model request timed out and send it again, which costs another request.
- The lead can pause and continue workers too, but never itself, and it cannot continue an agent you paused. **Stop** ends the turn and clears the pause.

### Spend

Claude Code and pi report what each turn cost; the card shows their numbers. Codex reports only tokens, so Mu computes its spend from [LiteLLM's public price list](https://github.com/BerriAI/litellm). For that, Mu downloads the list from GitHub when it starts, every four hours, and when it sees a Codex model that its copy does not contain. The copy is `litellm-prices.json` in the data directory. Set `pricing.enabled` to `false` in `config.json` to stop the downloads. When a price cannot be found, the card says so and why. See [Codex pricing](architecture.md#codex-pricing).

## Chat

![A task room: the lead hands work to a worker and a reviewer](images/chat-room.webp)

Choose a conversation from the **Conversations** list in the chat header. There are three kinds:

- **Private chats.** Every agent has one with you. The chat view opens your private chat with the lead. A message in a private chat reaches that agent without a mention.
- **Rooms.** The lead creates a room for each task or activity and invites the workers. You can read every room and write in it. Create a room yourself with **＋ Room**, and add agents with **Invite agents**. The **New agent** and **＋ Room** forms open with a note that you can ask the lead in chat instead; its link closes the form and opens your chat with the lead. The forms are for when you want more control. The note is absent when there is no lead yet, and from the invite dialog.
- **Common**, the team-wide room, for coordination that concerns everyone.

**Who receives a message.** In a room, a message reaches the members it mentions (`@worker-one`); `@all` reaches every member of that room. An agent's final reply goes back to whoever's message started its turn, even without a mention: to you when you asked, so a worker you question in a task room answers you and does not wake the lead. When your message reaches no agent, because it mentions nobody or its recipient is stopped, Mu posts a notice in the conversation. (A [comment on a visual](visuals.md#comment-on-a-visual) is different: a stopped author is woken by it, and the panel tells you before you send what will happen.) Agents answer in the conversation that received the request; the lead sends you summaries in your private chat.

Messages support Markdown: code blocks, lists, links and tables. Each message shows its number. A reference such as `` `#123` `` in a message is a link that opens and highlights message 123; a plain #123 without code formatting, such as a pull request number, is not a link.

**Files and images.** Add files to a message with the attachment button beside **@**, or drop files anywhere on the chat; files dropped elsewhere on the dashboard are ignored. A message can hold up to ten files; each is at most 20 MiB, and the first four supported images keep image previews. Additional images stay as ordinary file attachments. Mu can stage up to 50 files or 200 MiB while they wait to be sent; staged files expire after an hour, and a service restart removes them. Paste a screenshot into the message box to attach it as an image. Pasted images without a browser filename get a generated name with an extension from the detected image format. Files wait above the controls, where **×** removes one; they stay with their conversation, as the draft text does, until you send the message. A message still needs some text. Mu stores each file under `uploads/` in its data directory and gives its absolute path to the receiving agent. The first four PNG, JPEG, GIF and WebP still pictures of at most 8 MiB and 8000 pixels on a side keep their thumbnail preview and go to image-taking agent CLIs as images. Their thumbnails show their names; click one to see it large and download it. Other files appear under the message with their name, size and a **Download** button. If a stored file is unavailable, its message remains visible and the file is labeled unavailable. Codex and pi can retrieve a file with Mu's membership-checked `file` command; see [Security](security.md#uploaded-files).

**Which room a message came from.** The lead often writes in your private chat from a turn in a task room, so messages about several tasks arrive side by side. Such a message carries a small label with the room's name in its header, after the message ID. Click the label to open the room. Only the lead's messages get a label. A message from the lead's own chat, from a turn in a private chat, or from a room that no longer exists has no label; Mu never shows an ID in a room's place. The label comes from the message's `turnConversationId` and appears only in private chats; in a room, every message already belongs to it.

**Files and folders in text.** An absolute path in a message, bare or in a code span, such as `/Users/you/project/demo.mp4`, shows as the name of the file, `demo.mp4`, followed by a 🔎. Hover over the name to read the full path. Click the name to open a file with its default application, as a double click in Finder does (Mu hands the application a link to the file in its own data folder, so a file on another volume can only be revealed, and an application that saves by replacing the file saves next to that link, in `local-open/opened/` of the data directory, where Mu keeps it; the links that were not replaced are removed after a day), or to show a folder in Finder with its first item selected; click 🔎 to show the item itself in Finder, selected in its folder. A path that starts with `~/` works the same way and means your home folder. The chip appears only when the path exists on the machine that runs Mu: `/api/state` in a sentence and a path in a fenced code block stay text, and so does a path inside a link or a URL. A `:12` after a path stays text.

Mu opens only what a double click should not turn into running code. The name opens a folder, and a file that is not executable and whose type is a document, picture, sound, video, text or source file, with the application that macOS has for that type. Only the first 20 paths of a message become chips. A script, an application or any other package, a disk image, a web page, a file without a type and an executable file show the name as plain text; only 🔎 works for them, so you can look at the item and decide. A type that no application is set to open, or whose application would run it, such as a terminal, is not opened either; Mu says so when you click, and 🔎 still works. Links to files are judged by their target. This works on macOS only; elsewhere paths stay text. [Architecture](architecture.md#local-file-links) and [Security](security.md#local-file-links) tell why.

**HTML attachments.** An agent can attach a small HTML page to a message, such as a game or an interactive chart. It appears under the message with its title and size and a **Run** button: nothing in it runs until you click. The page then runs in the message, as tall as its content up to a limit, gets the keyboard, and may play sound. Once you click elsewhere, click the page to give it the keyboard again; Mu stops a page that takes the keyboard by itself, so that it cannot read what you type in the dashboard. **Larger** shows it over the dashboard, and **Close** returns (so does **Esc**, unless the page has the keyboard); **Restart** loads it again. It keeps running while you stay in the conversation; when you come back to the conversation later, click **Run** again. The page runs in a sandbox without access to Mu, your sign-in or the dashboard, but a running page can still contact other hosts in ways the browser does not block; see [Security](security.md#html-attachments).

**Choices.** A question from an agent, whether it sent it with a command or ended its reply with it, can come with buttons, such as **Yes** and **No**. Click one to answer: Mu sends your answer to the agent that asked, quoting its question, and the message then shows what you chose instead of the buttons, with a link to your reply. To answer in your own words, click **Reply in words**, which puts a quote of the question into the message box, or write a reply that quotes its message number after `> Re:`. Mu marks the question as replied and links to your message. Pointing at a message's choices, at **Reply in words** or at its full context icon, or focusing one of them from the keyboard, tints the whole message in a soft violet of its own, so you see which message the control belongs to; nothing moves. On a new or revealed message the violet replaces its accent highlight while you point at or focus the control, and the highlight returns afterwards.

**Full context.** Every message has a small question-mark icon in its bottom right corner. Click it when you no longer remember what a message is about: an agent explains it in plain words, in at most two short paragraphs, assuming you remember nothing of the conversation. The explanation appears in a popover over the icon; close it with its **×**, the icon again, **Esc** or a click elsewhere. The agent that wrote the message explains it, from the session in which it wrote it, so it knows why. The lead explains the rest: notices from Mu, messages of retired or failed workers, and messages of manual agents, whose turns Mu does not run. Your own message in an agent's private chat is explained by that agent, and in a room by the lead. While the agent finishes another turn, the popover says that it waits; you can close the popover and come back, and the icon pulses until the explanation is written. While the agent writes, a soft green sweep runs over the note in the popover, and when the text arrives, the popover opens to it and the text fades in. With a wish for less motion in your system settings, the note stands still and the text appears at once. A written explanation is kept with the message and shown at once the next time, on every dashboard, and the icon keeps the accent color. Agents receive it with the message, too. An explanation is not a chat message: nobody is notified, and the agent's status and queue stay as they were; its cost counts in the agent's spend, also when it fails. When the agent's session and the earlier messages do not explain the message, the agent reads further back in the history of its conversation, the conversation's tasks, finished ones included, and the rooms of the tasks it names, before it writes; it reads only conversations it is a member of. The explanation is written for everyone who reads the message, so it leaves out what belongs to other conversations, such as your private chat with the agent. If the agent fails or is stopped before it finishes, the popover says so, on every dashboard, and **Ask again** asks the agent that can explain the message now. An explanation that runs longer than ten minutes is ended.

**Digest.** The lead can hold routine results, such as a pull request that is ready for your merge, for a [digest](cli.md#digest) instead of sending each one at once. While results are held, the header of your private chat with the lead shows a note beside the message count, such as **2 updates held for 14:00**. Click it to read them, by the room they came from; a room's name opens the room. When you write in the chat, the lead's next prompt includes the results. A result counts as delivered in its reply only when its complete original text appears verbatim; a paraphrase or shortened excerpt stays held for the window-end digest. If that post is already in progress, it may deliver an item also covered in the reply. Mu posts results still held at the end of their window, including when the lead says `NO_REPLY`, its turn fails, or it has not finished by then.

Above the message box, a line names the members that are running a turn in this conversation, and, dimmer, those working elsewhere.

When you open a chat, the messages that arrived since your last visit have a faint tint. Click a message, or press one of its buttons (the full context icon, a choice, **Reply in words**), and its tint goes, together with the tint of the new messages above it; the ones below stay tinted until you touch them or open the chat again. Unread counts (on the chat icon and beside each conversation) and the tint come from the same record, which your browser keeps. They survive a reload or closing the tab, and open tabs follow each other: reading a conversation in one clears its count in the others. Another browser, or a Mu on another port, keeps its own record, and a browser that has none starts with the existing history marked as read.

Messages that arrived while no tab was open count as unread on the next load, however long ago they came: what counts is your last reading position in each conversation, not the time. A count is exact up to 99; above that it shows **99+**. The first load fetches only the messages above your position, and only for conversations that are not archived. A conversation you have never opened since it was created has all its messages unread, and so does one that returns from the archive after its work was verified, because the record forgets archived conversations. When the record in the browser is unreadable, the page reports it in the browser console (**More tools > Developer tools**), together with the stored text, and starts again from the existing history marked as read. Each conversation keeps its own draft.

**Mentions of you.** A message that mentions you with `@user` gets a second badge, `@2`, in another color: in the corner of the chat icon and beside the unread count of each conversation. Only an explicit `@user` from someone else counts. `@all` is a broadcast to the room's agents, so it does not, and neither do plain messages in a private chat or your own messages. Click the badge on the chat icon for a list of the unread mentions, newest first, with each one's conversation, sender, time and the start of its text; click one to open its conversation at that message. Opening a conversation reads all of it, so its mentions leave the badge and the list together with its unread messages, and they survive a reload and follow other tabs in the same way. Mentions are found among the unread messages the page loads for the counts, so in a conversation with more than 99 unread messages, a mention beyond the first 99 shows once you open it.

**Mentions.** Type `@` in the message box, and a list of the agents you can mention opens above it, with each agent's role and status; it narrows as you type. **↑** and **↓** move, **Enter** or **Tab** inserts `@name` and a space, and **Esc** closes the list. With no list open, **Enter** sends as usual, and so does a name that matches nobody. The list offers `@all` in a room or Common, and only the members of the conversation that can still receive a message: not you, and not stopped agents. It does not open inside a word such as an e-mail address, or in code. The **@** button beside the box opens a list of the same members by mouse. Comments on a visual go to its author without a mention, so their box has no list.

At the bottom of a chat, **Enter** sends a message and **Shift + Enter** adds a line. The live UTF-8 byte count appears beside the sender label and **Send** button. On narrow screens, the keyboard hint is hidden visually so the count stays visible; the textarea keeps the hint as its accessible description.

## Tasks and verification

A task is a piece of work the lead delegated. It has a title, a description, a room, assigned workers, a result, and a status:

- **Active**: the work is in progress.
- **Ready to verify**: the lead recorded the result and asks you to check it.
- **Verified**: you accepted the result.

The icons in a task card's top right corner show its status (hover for the name) and open the card as a larger dialog with the full result. On a ready task, the check mark **Mark verified** verifies it. Only you can verify a task; an agent finishing its turn does not.

After you verify a task, Mu tells the lead, and the lead retires the task's workers. A worker that another unverified task still needs, or that is still processing messages, stays, and the card says why. Retired agents keep their history. If Mu could not notify the lead, the card shows the error and **Retry lead notification**.

You can stop any agent from its card at any time. A stopped agent, or one in `error`, takes no turns until you resume it from its card (the same as `node src/cli.mjs status --id ID --status idle`). Before you resume a failed agent, look at its work: its CLI process may have left changes behind.

**Archived items.** By default the dashboard hides verified tasks, workers whose tasks are all verified, their private chats, and rooms whose tasks are all verified. Anything still tied to unverified work stays visible. The lead, its private chat and the common room are never hidden. A task named in chat or elsewhere in the dashboard shows its title struck out once the task is verified; the link still works. Turn on **Show archived** in the top bar to see everything. The same switch lists the [visuals](visuals.md#archive-a-visual) that you archived yourself.

## Waiting for you

At the top of the workspace, the lead lists each decision that blocks a task, in one sentence, for example "Release 1.2 waiting for your approval to push". Tasks that only wait for verification are not listed; they have their cards.

Each card shows its text and, in a narrow column at its right edge, how long it has waited ("3 h", "8 d") above a stack of icon buttons: Done, and one icon for each link the lead gave it. The message icon opens the message that asks the question, in its conversation, scrolled to it and highlighted briefly; the task icon opens the task. Click the card's text to answer: it opens your private chat with the lead, with `> Re: <card text>` already in the message box. The lead removes the card once you have decided. You can also remove a card yourself with the **Done** icon (the check mark), for example when a decision was settled elsewhere or no longer matters: the card goes, and Mu tells the lead in your private chat which card you dismissed, so it can act on it. You cannot add cards yourself.

## Focus list

Below "Waiting for you" is your personal list of what is in progress, in two lanes:

- **Focus**: work that you or your agents are doing.
- **Control**: work where someone outside your agent team has the ball and you are waiting for them.

Use it like a board:

- **＋** in a lane adds a card. Enter saves it; Escape or an empty text drops it.
- Double-click a card's text to edit it.
- Drag a card to reorder it or to move it to the other lane. Drop it anywhere in the lane's box, also under its cards or on its header; the two lanes are always equally tall, so a short lane has room below its cards.
- The circle checks a card off. Checked-off cards wait in the **Archive** (top right of the section); **Restore** brings one back.
- The **×** deletes a card after a confirmation. Mu keeps a record of deleted cards.
- To link a task to a card, click the link icon in the task card's top right corner and pick the card. A task belongs to at most one card. A card shows one small square per linked task, colored by the task's status; click a square to open the task.

The lead can add, edit, move and link cards for you, and checks off or deletes them only when you ask. Workers cannot change them. Mu records each card's history (creation, moves between lanes, check-offs, deletion); `node src/cli.mjs activity history --id ID` prints it.

## Reminders

Every pending [reminder](cli.md#reminders) is listed in the **Reminders** section of the overview, below the focus list, with its next time and zone, cadence, conversation, the agent it wakes and its full text, as small cards in a grid, three to a row on a wide window, fewer on a narrow one. The section is there only while a reminder is pending. **Edit** opens the reminder in place: change the time (a date and time with a zone or an offset, such as `2026-12-07 20:40 Europe/Berlin`), whether it repeats once, daily or on weekdays, the agent (any agent of the conversation that still takes turns) or the text, and **Save**; a refusal, such as a time that has passed, shows in the form. The form takes the whole row. Escape or **Cancel** drops the edit. If Mu posts or cancels the reminder while you edit it, a notice says so and shows what you had typed, so nothing is lost silently; if the lead changes it meanwhile, the form says it changed elsewhere, and only the fields you change replace the new values. **Remove** asks first on the row itself. The conversation's name opens it.

The chat header shows the reminders of the open conversation as a note beside the message count, such as **Reminder 2026-12-07 20:40 +01:00**; with several, it names the next one. Click it to open a dropdown with each reminder's next time, cadence, agent and full text, and a **Remove** action; Escape or a click elsewhere closes it. A one-shot reminder leaves both places when Mu posts it. A series stays for its next occurrence, until you or the lead cancels it. You edit and remove reminders as yourself: the lead sets them.

## Transcripts

**Transcript** on a Claude Code, Codex or pi agent's card shows the agent's own session for one conversation: its prompts, replies, thinking where the CLI records it, tool calls with their results, and context compactions. Each conversation has its own session; choose it at the top.

- The newest turns load first; **Load earlier turns** goes back five at a time. Each turn shows the chat message that started it.
- The viewer reads the CLI's session file and does not follow a running turn: choose **Reload** to read it again.
- Long text shows its first 8,000 characters; **Show all** loads the rest.
- Tool calls are laid out by tool: a shell command, the file of a read, the content of a write, an edit as a diff. **Raw input** shows a call's input as the CLI recorded it.
- Mu masks its own credentials and common secret formats, such as API keys, access tokens and private keys. Masking hides them from the screen; it does not make a transcript safe to share.
- Only you can open transcripts. Agents cannot, and no CLI command shows them.
- If the session file is gone, for example because Claude Code deleted it after its cleanup period, the viewer shows an error that names the file.

## Visuals

**Visuals** in the left rail lists the documents that agents wrote for you as cards, newest change first, each with a link to its task; a task card links to its visuals, and a visual's ID in chat is a link. **Find a visual…** searches the list, and **Archive** on a card, in the viewer or beside a visual named in chat hides a visual you are done with; **Show N archived visuals** brings it back into the list (see [Archive a visual](visuals.md#archive-a-visual)). The viewer follows the newest version as the agent rewrites sections, and steps back through every earlier version. Select text in a visual to comment on it, and answer its questions in place; comments and answers go to the agent that wrote the visual. See [Visuals](visuals.md).

## Brag doc

**Brag doc** in the left rail shows what the team achieved: a short summary per day, and in **Weekly** and **Monthly**, one per period. The lead writes these pages when you ask it to *dream*: to review how the team worked (see [The lead](lead.md#dreams)). You can edit them too.

The pages are Markdown files in `brag/` in the data directory (`~/.mu/data/brag/` by default):

| File | Page |
| --- | --- |
| `YYYY-MM-DD.md` | One day (UTC) |
| `YYYY-Www.md`, for example `2026-W45.md` | One ISO week |
| `YYYY-MM.md`, for example `2026-11.md` | One month |

A week or month page appears with the first dream after the period ends. The view ignores a file with another name, an impossible date, a size above 64 KiB, or a symbolic link, and lists it at the top. The view reads the files each time you open it.

## Reading settings

![The four dashboard themes: Mu original, Tidal Ledger, Citron Observatory and Ember Terminal](images/themes.webp)

**Reading settings** at the bottom of the left rail opens a small panel for text size and theme. Five text sizes run from smaller to larger, with a slightly smaller size selected by default. The size applies across the dashboard and is remembered in this browser.

Themes appear as split-color swatches with **Aa** set in each theme's typeface. Hover over a swatch or use its accessible label to read the theme name. The theme applies at once and is remembered in this browser. All themes respect the system's reduced-motion setting, which turns off the dashboard's animations.

To add a theme, see [Development](development.md#add-a-dashboard-theme).

## Keyboard

Every choice list (the conversation list and the fields of the new-agent form) opens with a click, Enter or Space; the arrow keys, Home, End or typing move the selection, Enter chooses, and Escape closes. In Reading settings, Tab moves through the size buttons and theme choices, the arrow keys move among themes, and Escape closes the panel. Escape also closes an opened task card.

**⌘L** (**Ctrl + L** off a Mac) opens your private chat with the lead and puts the cursor in its message box, from wherever you are: another view, another chat (its draft stays there), a text field, a visual (also with the cursor inside the visual itself), or an open task card or transcript, which close. In the lead's own message box it keeps your text and the cursor where they are. A dialog with a form (**New agent**, **Create task room**) keeps the key and its text; the browser then does with it what it always does. So does a dashboard without a lead. The shortcut is also in the tooltip of the chat icon in the left rail.

The key is the browser's own "go to the address bar", and only the browser decides whether a page may take it. Chrome and the browsers built on it reserve few keys (for tabs, windows and quitting), and this is not one. If a browser keeps the key for its address bar anyway, the dashboard cannot use it there; the chat icon in the left rail opens the same chat.
