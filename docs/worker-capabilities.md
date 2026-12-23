# Plan for worker capabilities and context

**Status** — Proposal. [Security model](security.md) describes what Mu enforces today.

A lead should be able to give a reviewer one brief, one screenshot and a way to report findings, even when the task room contains months of unrelated work. The reviewer should see the screenshot on the first turn and know how to fetch the brief again. Neither joining the room nor learning another message ID should give the reviewer more access.

Start with managed team workers. Keep the user, manual agents acting with the user's credential, the lead and [PR analysis](architecture.md#pull-request-analysis) on their existing paths. Preserve the narrower PR analysis rules. The service owns enforcement. A worker skill explains how to use what the service granted.

## A first assignment

Suppose the lead assigns a worker to review the layout in task `task-42`, in room `issue-42`. The lead selects a proposed `review` preset and pins message 81 and its first image. The worker also needs to follow new messages addressed to it in that room.

| Resource | Operations the service grants | Context Mu supplies |
| --- | --- | --- |
| Assigned task | Read its ID, title, status and room ID | Brief and current task summary |
| Message 81 | Read its text and attribution | Pinned excerpt with source ID and a command to read the rest |
| Image 1 on message 81 | Read this image | Image if the adapter supports it and it fits, otherwise the fetch command |
| Deliveries for this assignment | Read messages addressed to this worker in this room since assignment | Current batch in order, including who asked |
| Room `issue-42` | Return the final reply to this room | Destination, audience and reply instructions |
| This worker | Update its work status | How to report a blocker |

Through Mu, the reviewer can read message 81 again. It cannot list the room history, read a second image, see an explanation added to the message, post an intermediate update, or fetch the user's original private request. How far that holds outside Mu's API depends on the worker's sandbox, as [What a grant does not cover](#what-a-grant-does-not-cover) describes. The final reply is visible to the room. The issuer must see that audience before sharing the brief, whether the issuer is the lead in the CLI or the user in the dashboard. For the first release, pins must come from the same room. The lead can write a self-contained summary when the source is elsewhere.

For an implementer, the lead could add room history and search, intermediate posts, or visual creation in that room. A history grant makes older messages retrievable without putting them all in the prompt. A context selection can reduce what Mu sends initially. It can never grant access. Presets expand into concrete operations and resource IDs at assignment time, so changing a preset later cannot change existing assignments.

A proposed assignment request would carry the following fields alongside the existing worker, task and conversation IDs. Here the image is granted and selected explicitly. Removing its entry from `context` leaves it available on demand. Removing it from `allow` while still requesting it in `context` makes the assignment invalid.

```json
{
  "preset": "review",
  "allow": [
    { "operation": "message.read", "messageId": 81 },
    { "operation": "image.read", "messageId": 81, "index": 1 }
  ],
  "context": [
    { "kind": "excerpt", "messageId": 81 },
    { "kind": "image", "messageId": 81, "index": 1 }
  ]
}
```

## What carries authority

Today [caller identity](architecture.md#caller-identity) establishes the agent for a turn. Many reads then use membership across all its conversations. [The runner](../src/runner.mjs) also supplies data directly, resumes a session by conversation and delivers final replies after the process exits. The API, the prompt, the session and the delivery all need to agree on the assignment.

1. **Create the grant.** The user or lead supplies a structured request with the assignment through `spawn`, `register` or task assignment. Resolve it in the service against the actual worker, task, room and resources. Check the issuer may assign the worker and delegate each requested operation there. Keep a closed list of delegable worker operations and apply the existing role, adapter, ownership and membership restrictions as ceilings. For self-only operations check the target worker. Reject unknown operations, mismatched resources and unauthorized pins together, before queuing any work. Workers cannot issue, edit or forward grants.
2. **Persist the decision.** Store a separate versioned record in SQLite with assignment ID, worker, task, conversation, issuer, concrete grants, selected context references, revision and lifecycle state. Commit assignment and grant together. Link each queued delivery to its assignment. For the first release allow one active assignment per worker and room. Refuse ambiguous routing. An invitation, mention, task description or worker status update cannot change the record.
3. **Issue a turn credential.** At dispatch, resolve the active revision and intersect it with the turn's purpose and current restrictions. Bind that result to the existing opaque credential in `Identity.agentTokens`. Keep the file lifetime, socket binding and revocation in `src/identity.mjs`. Only the service resolves a credential to its authority. IDs in a prompt or request are selectors. Never put a bearer secret in a grant record, prompt, audit event or command line.
4. **Check each use.** Preserve the resolved turn in `src/server.mjs` alongside the caller ID. Use one policy module to check an operation against the canonical stored object and produce allowed fields. Require a current revision. On a scoped assignment, one that carries a grant, a request without a matching operation is denied. Membership alone no longer answers it. Recheck after asynchronous work before releasing data or committing an effect. Keep user and lead checks in place.

Return the same missing-resource response for hidden and absent objects. For a denied operation, name the missing permission without disclosing hidden resources. Show the issuer the effective grant and revision, who changed it and when. Record denials with operation and reason, omitting credentials, content and raw query strings. A worker can explain a missing grant in its final reply. The lead can narrow or expand it within the same delegation limits.

## Build the prompt from the same decision

In `src/runner.mjs`, construct a typed context for each turn before formatting text or staging images. Give the builder only authorized readers. Use that same view for CLI reads, batch sizing and adapter input. Define each operation once with its resource type, authorization check, fields it can expose and any prompt instructions or context providers it enables. For example, `image.read` enables the image fetch command and the provider for a selected image. It never enables a history query. An operation without a policy cannot be issued.

- Start with identity, workspace, assignment, audience, the applicable instructions and a short list of available actions. Split the worker skill into common rules and sections selected by operation. Omit irrelevant tool instructions and the global projects index. Keep safety and coordination rules even for a worker with minimal access.
- Include the current delivery batch and then selected references in issuer order. Budget the rendered text and pictures using the runner's existing limits. Split batches without losing messages. Shorten optional excerpts first and give a source ID and authorized retrieval command for omitted content. Fail a single oversized required item explicitly. Label quotations as content and keep them separate from service instructions.
- Project nested fields explicitly. Reading text does not include attachments, local paths, visual feedback, message explanations, source conversation metadata or another worker's assignment. Check each before rendering a hint, staging bytes or exposing a download. Filter lists, inboxes, search results and counts before pagination. Validate both source and destination for sharing. Keep forwarding disabled until it has an explicit grant.
- Key session reuse and skill delivery by worker, conversation, assignment, revision and purpose. On a change start a fresh native session, resend applicable instructions and discard stale resume references. Check adapter resume arguments, usage lookups and compaction bookkeeping too. A worker's direct chat needs its own user-authorized scope. An explanation gets a separate read-only scope for the requested excerpt and a result tied to that message. Neither inherits the task session. For a scoped worker this replaces today's rule that [the author explains in the session that wrote the message](architecture.md#full-context-of-a-message). The excerpt that the user's request lets the explainer read must not remain in a session that later task turns resume. The explanation loses what the task session knew, so update that section and the choice of explainer in `src/contexts.mjs` with this change.

## Enforce the entire lifetime

Check routing at enqueue and dispatch. A room mention outside scope must not launch a turn. Tell the sender when work cannot be delivered. Keep ordinary chat, direct chat and explanation work separate. Pin batches to one assignment and revision. Service-managed acknowledgements cover only the messages in that batch.

Apply the same policy to `sendAs`, automatic reply routing, mentions that wake peers, blocked notices and `Runner.deliver`. Limit the review preset to replying to its requesters in the originating room. Explicit mentions cannot expand that set. Save the assignment, revision, audience and covered message IDs with a pending result. After the credential expires, revalidate this limited delivery against the current grant on every attempt, including after restart. Preserve acknowledgement of a confirmed send and the existing retry of an unsent, still-authorized result.

On grant replacement, removal from an assignment, loss of membership, verification or retirement, invalidate the old revision immediately. Revoke live credentials, cancel affected runs including paused ones, and hold stale work and unsent results for the issuer to inspect. Never silently deliver an old result under a new grant. A stop ends the turn. A resume or clean restart must resolve the grant again. Preserve the existing inspection requirement after a crash.

## What a grant does not cover

These controls govern what Mu provides and accepts. They cannot recall data already disclosed or prevent a worker from quoting readable text in an allowed reply. Treat every input as shareable with the output audience.

A grant binds a worker only as far as its sandbox does, like [today's role rules](security.md#how-strong-the-isolation-is). pi and Codex workers cannot read the data directory, so Mu's API is their only way to its records, and the grant holds there. They can still read most of the file system, and a Codex worker can reach the chat server, where any local process reads the common channel. Claude Code and custom adapters run with the user's permissions. Such a worker can read and write the database, read the uploads and take the user's credential. Its grant decides what Mu sends and serves and stops accidental reads. It is not an isolation boundary. Show the adapter's isolation next to the grant wherever the issuer sees it.

Keep filesystem, network, command execution and provider retention separate in the UI and [sandbox documentation](harnesses.md). A review preset alone cannot make a checkout read-only. A later adapter change could narrow writable roots and network access where supported. Refuse a requested isolation guarantee when the adapter cannot enforce it.

## Delivery sequence

Each step below should leave existing users with a working service.

1. **Policy and storage.** Inventory worker routes and non-HTTP paths, then add the grant schema, validation, projections and revision checks. Mark existing assignments and assignments created by the old workflow as legacy. Add a route coverage test that requires an explicit decision for every worker-facing operation. Exercise the policy with fixtures while keeping issuance disabled.
2. **One complete review workflow.** Wire the review preset through assignment, dispatch, credentials, API, prompt, session, delivery and revocation. Exercise with a fake adapter and real HTTP. Enable it only for explicitly scoped assignments once all paths enforce it, and only for a worker without a legacy assignment. A legacy turn reads every conversation the worker is a member of, including the scoped room. Let the issuer preview the effective grant and reply audience before assigning, then inspect and revoke the grant, from the CLI. Keep unsupported actions closed. These include the scoped worker's direct chat and explanations until step 3.
3. **Everyday work.** Add implementer actions, direct chats and explanations. Extend the dashboard with the CLI’s inspection and revocation controls. Show the effective permissions, prompt preview and reply audience before assignment. Update the worker and lead skills, CLI guide, architecture and security table together. Check the shared-record guards in [Development](development.md#changes-that-reach-across-mu).
4. **Cutover.** Use the explicit legacy marker recorded for pre-existing assignments in step 1. Show their current broader access to the issuer and offer conversion with a fresh session. Default new assignments to scoped access once common workflows pass. Missing, corrupt or unknown versions must never select legacy access. Remove compatibility after all active assignments convert or finish. Coordinate CLI and service deployment with a restart. To roll back, disable new issuance and suspend scoped assignments on a version that understands the records. An older service that ignores grants could otherwise resume them with broader access.

## Acceptance tests

Use two workers in the same room with different grants, a second room and a private chat. Seed distinct markers in each source and capture actual adapter input, staged files and outbound messages.

| Scenario | Evidence required |
| --- | --- |
| Review example | The pinned text and first image arrive. A follow-up can fetch them. Other markers are absent from prompts, API responses, errors, search and files. |
| Delegation and identity | An invalid pin rejects the entire assignment. A worker cannot widen access through the CLI, raw HTTP, another worker's ID, or a room invite. Existing socket and credential lifetime tests still pass. |
| Narrowing and revocation | Change scope during a read, a paused turn and a failed delivery. No stale response, new effect, session resume or automatic replay occurs. An unchanged retry sends once and acknowledges only its batch. |
| Context and recovery | Exercise long briefs, unsupported images, handoff, explanations, direct chat, compaction and restart. Verify source references, prompt limits, fresh sessions where required and no cross-task carryover. |
| Compatibility | Exercise new, converted, legacy and malformed records. A worker cannot hold legacy and scoped assignments together. User verification, lead delegation limits, manual agents and PR analysis keep their existing boundaries. |
| Sandbox limits | The issuer's view of a grant names the adapter's isolation. A request for an isolation guarantee that the adapter cannot enforce is refused. |

Run `npm run check` and `npm test` for each implementation step. Use the isolated broker for delivery and restart tests, and `npm run test:browser` for the dashboard controls.
