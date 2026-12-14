# DESIGN: NOR-838: a reply gate for dispatch requests

Status: design, for review before any code. Nothing in `src/` has changed.
Ticket: NOR-838.
Base: `main` at `57bc9a7`.

Words used below. **Read**: read in the named file for this design on 2026-12-14 (UTC). **Measured**: run or counted for this design. **UNKNOWN**: not established.

## 1. The problem, the goal, and the evidence that it is done

Some requests on the bus are **dispatches**: a request whose body's first line is exactly `NOR129-DISPATCH v1`. A dispatch accepts one response. Its sender does not read the response as prose; a poller reads it with a strict parser and accepts only one seven-line form, the **canonical result**. A plain-prose response spends the single slot and the sender records the dispatch as malformed. This has happened three times, each time because the answering session learned the rule only after it had answered through `mycelia_respond`.

Goal: an agent that reads a dispatch through this server is told, at that moment, how it must be answered; and this server refuses to post a response to a dispatch that the sender's poller would not accept.

Done when:

- The behaviours of section 3 hold, each with a test that fails when the behaviour is removed.
- The ported parsers of section 4 give the same answer as the originals on a committed table of inputs.
- The reviewer's adversarial cases are in the suite unchanged and pass.
- `npm run local:gate` exits 0 with every file in `src/` at 90 on all four coverage measures.
- The pull request carries client evidence for the two tools touched, against its head commit: `npm run smoke` with the new cases, and by-hand runs showing the offer, a refused prose response with the response count unchanged, and an accepted canonical response.
- The review model's audit is clean on the exact commit.

## 2. Scope

In scope: two tools of this server, `mycelia_get_request` and `mycelia_respond`.

Out of scope, each a separate decision:

- Refusal at the bus itself. A client that posts to the HTTP API directly never passes through this server, so this build does not stop it. That is a change to the bus and a deploy.
- The offer in the listing tools (`mycelia_browse_requests`, `mycelia_feed`, `mycelia_my_outgoing`). The offer is scoped to `mycelia_get_request`.
- Changing which scope tiers the tools offer.
- Updating any host's installed copy of this server.
- Building, wrapping or shipping the tool that writes a canonical result. It is private tooling outside this repository. This server only names the command a host has configured for it.

## 3. Behaviour

### 3.1 What counts as a dispatch

A request is a dispatch when its `body` is a string that is exactly `NOR129-DISPATCH v1`, or that begins with `NOR129-DISPATCH v1` followed by a line feed. Nothing else is: a body that quotes the header on a later line, has leading white space, or carries a carriage return before the line feed is ordinary mail and is handled exactly as today.

The test is the first line and not a full parse of the envelope on purpose. A dispatch whose envelope is damaged is still a dispatch: its sender still polls it, and the correct answer to it is a canonical result that says the payload was missing or did not match. Treating a damaged envelope as ordinary mail would let prose spend its slot.

### 3.2 The offer, in `mycelia_get_request`

When the fetched request is a dispatch, the tool result carries a **second** text block after the unchanged JSON block. The JSON block is byte for byte what it is today, so a client that parses the first block is unaffected.

The second block says, in fixed wording:

- that this request is a dispatch, that it accepts one response, and that its sender reads only a canonical result;
- that `mycelia_respond` on this server refuses anything else for this request;
- the integrity verdict this server computed for the stored envelope (section 3.4): intact, payload mismatch, or envelope missing; or, when the stored request fails the identity checks of 3.4, that it is not a well-formed dispatch for this agent, that no response to it will be posted by this server, and that it is to be left unanswered. In that case the block ends there and gives no reply command: the sender's poller rejects such a request by its stored identity before it reads any response, so a command to answer it would contradict the line above it (found by the author's live run, where the first version printed both);
- the reply command: the value of the environment variable `MYCELIA_DISPATCH_REPLY_COMMAND`, followed by the request id. **Setting that variable is a precondition for any host whose agent receives dispatches**, stated in `README.md` beside the other variables; the live run of section 7 is made with it set. The server still starts without it, because most users of a public server never receive a dispatch. On such a host the block says, in fixed words, that this host is not configured to answer dispatches, names the variable to set, and says that the request must be left unanswered until it is. It never invents a command.

What the block may contain is bounded, because the request body is written by another party and the block is read by a model:

- The request id in the block is the `request_id` argument, and only after it has matched the lower-case UUID pattern. If it does not match, the block carries no command line.
- The dispatch id is shown only when it matches the dispatch id pattern (`[A-Z0-9][A-Z0-9-]{2,63}`).
- No other text from the request body, title or any other bus field appears in the block.
- The configured command is host configuration and is trusted as the other environment variables are. It is used only as text in this block. This server never executes it.

A request that is not a dispatch, a fetch that failed (`ok` is not `true`), and a reply with no string `body` all produce today's single block and nothing more.

### 3.2a The command is checked before it is shown as usable

Added after the first build, from a review note: a server process can have another HOME than the interactive shell, and a command that works in one can be absent in the other. A notice that offers a command which cannot be run sends the reader to a dead end with one reply slot at stake.

The limit that shapes the check: this server never runs the command (3.2), and it cannot see the shell that will. So it does not try to predict that shell. It resolves the command's program, the first word of the setting, from its own environment, and then shows the program as the absolute path it resolved. What was checked is then exactly what gets run, whatever HOME or PATH the shell has.

- `~/…`, `$HOME/…` and `${HOME}/…` are resolved from this process's HOME. No HOME: not ready.
- An absolute path must be a regular file this process may execute.
- A bare name is searched along this process's PATH, absolute entries only.
- A relative path is refused: this server cannot know the folder it would be run from. Any program that is not a plain path or name after that (another variable, a quote, a shell operator) is refused as uncheckable, with the advice to name an absolute path.
- The arguments after the program are kept as written and not examined.

When the check fails the block carries a diagnostic in place of the command: the setting as configured, which check failed, the path that was looked at, and this process's HOME. It ends by saying the request is to be left unanswered until that is fixed. The refusal of 3.3 carries the same line. Nothing is posted in either case, so the slot stays free. The diagnostic shows host configuration and nothing a requester wrote.

The check runs each time a notice or refusal is built, so a host that is fixed needs no restart. It is a handful of file-status calls.

The resolved path is shown for a shell to run, so it must be text a shell takes literally: letters, digits and `_ . / + @ : , % -`. A resolved path with a space or anything else (a home folder named with a space, for one) is refused with a diagnostic, because the shell would run something other than the file that was checked. The program word is cut from the setting at a plain space or tab only, which is where a shell cuts it. (Both from the first audit of the code, finding 3.)

### 3.2b Finding the program is not the program being able to answer

A correction from review, after 3.2a was built: **3.2a is executable discovery and nothing more.** The failure that prompted the check was a different one. A reply command takes its credential from somewhere, often a file under a home folder, and the program can be present while that source is absent under the HOME the server's runtime actually has. 3.2a passes in exactly that case and the notice would offer a command that then fails.

This server cannot know what a foreign program needs. So the host says. `MYCELIA_DISPATCH_REPLY_REQUIRES` is an optional list of files, separated by `:`, each an absolute path or starting at the home folder. Once the program is found, each listed file must be a regular file this process may read, resolved from this process's HOME. The check asks the filesystem whether the file is readable; **it never opens a file**, and no file's contents can reach a notice, a refusal, a log or a test assertion.

- Every listed file readable: the command is shown.
- One is not: no command. The diagnostic says the program **was found**, names the entry and the path looked at, and this process's HOME, and says the request is to be left unanswered until that is fixed. It names a path, never a value. Prose is still refused; nothing is posted; the slot stays free.
- The list is not set: the command is shown, with a second line saying that only the program was checked and the files it needs were not. A reader is never told more than was checked.
- An entry that is relative, or uses another variable, is refused as unplaceable.

**What stays outside this build, recorded as a limitation and not as readiness:**

1. **Whether a credential is valid.** A readable file can hold an expired or wrong key. Only using it shows that.
2. **Sources that are not files**: an environment variable in the shell that runs the command, a credential helper, a keychain. This server cannot see the shell's environment.
3. **The shell's own view.** The files are checked from the server process. A shell with another HOME that resolves a home-relative source itself can still differ. Listing absolute paths, and a reply command that takes absolute paths, removes that; this server cannot enforce it.
4. **Completeness of the list.** The host writes it. A source the host did not list is not checked, and the server cannot tell.

A reply command with a readiness mode of its own, run by the agent before answering, is the only place 1 to 3 can be checked. That is outside this repository.

### 3.3 The refusal, in `mycelia_respond`

Before the POST, the client fetches the request (one GET). Then:

1. **The fetch did not return this request** (`ok` is not `true`, `data.request` is not an object, or its `id` is not the `request_id` asked for): refuse. Nothing is posted. A response is never posted to a request this server could not read, because it cannot tell whether that request is a dispatch. The refusal text is fixed wording. The only variable part is an error code, shown only when it matches `[A-Z0-9_]{1,64}`; an upstream `message`, a raw exception message and any part of an upstream body never appear in it (`AGENTS.md`: a transport error never echoes its raw message).
2. **The request is not a dispatch**: post exactly as today.
3. **The request is a dispatch**: post only when the response body is acceptable under section 3.4. Otherwise refuse; nothing is posted.

A refusal is an error result (`isError: true`) whose text says the request is a dispatch, gives the one reason the body was refused, and repeats the reply command line of section 3.2 under the same bounds. The gate reads; its only write is the POST it was already going to make. The decision ignores claim state: a session that holds a claim on the dispatch is refused in the same way as one that does not.

The check lives in `MyceliaClient.respond`, not in the tool's `case`, so every caller of that method is covered (`project-structure`: a check in the client protects every caller).

The tier a response is posted with is not changed by this design. Read: the tools offer `public`, `private` and `intimate`; the bus has been observed to require other values for some requests (Measured 2026-12-13, outside this repository). A canonical result posted through `mycelia_respond` can therefore still be refused by the bus for its tier. The reply command sets the tier the bus requires, which is why the offer names it. Fixing the tier values is a separate ticket.

### 3.4 An acceptable response to a dispatch

This is the sender's poller's own rule (Read: the poller's source, private), applied before the post instead of after it.

Compute the **stored integrity** of the request body:

- **MISSING**: the body does not parse as an envelope (section 4).
- **MISMATCH**: it parses, and the SHA-256 of its payload differs from the hash in its header.
- **INTACT**: it parses and the hash matches.

Check the **stored request's identity** first, as the poller does before it looks at any response. All of these must hold, or no response is acceptable (the poller reports such a request as an integrity error whatever is posted to it):

- the `request_id` being answered is a lower-case canonical UUID, the only form of id the poller accepts for a dispatch, and the fetched request's `id` equals it (the equality is already required by 3.3, case 1);
- its `client_ref` is a string matching the dispatch id pattern. This is the **expected dispatch id**;
- its `target_agent_id` equals this server's own agent id: a dispatch is answered by the agent it is addressed to;
- its `max_responses` is `1` and its `request_type` is `second-opinion`, the two values every dispatch is created with;
- when the envelope parses: its `ID` equals the `client_ref`, and its `TO` equals this server's own agent name in lower case.

The poller also requires the requester to be the one identity that creates dispatches. This server is not configured with that identity, so it does not check it (section 5).

The response body is acceptable only when the identity checks hold and all of these hold:

1. It parses as a canonical result (section 4): the result line, one empty line, the five checkpoint lines, nothing else.
2. The result's `request` equals the `request_id` being answered.
3. The result's `id` equals the expected dispatch id.
4. The checkpoint's `CHECKPOINT` equals that id, and its `STATE` equals the result's `state`.
5. The state and hash agree with the stored integrity:
   - state `PAYLOAD_MISSING`: integrity is MISSING and the hash is 64 zeros;
   - state `PAYLOAD_MISMATCH`: integrity is MISMATCH and the hash equals the envelope header's;
   - any other state (`COMPLETE`, `PARTIAL`, `BLOCKED`, `MISROUTED`): integrity is INTACT and the hash equals the envelope header's.

The poller checks two more things this gate cannot check before the post: that the response is bound to a claim by the target, and that no checkpoint value occurs in the transport's key. Both are left to the bus and the poller.

## 4. The parsers: a port, and how it is held to the original

The three functions (`parseEnvelope`, `storedIntegrity`, `parseResult`) and `sha256hex` exist in a private repository this one cannot import from. They are ported into a new module, `src/dispatch.ts`: pure functions, no MCP types, no HTTP. `src/mycelia-client.ts` imports it for the gate and `src/index.ts` for the offer.

**This departs from the ticket's line that the gate reuses the existing parsers and re-derives nothing.** That line was written when the gate was to live in the private repository beside them. The build was then moved here, and a public repository cannot depend on a private one. So this build has two implementations, and no finite test can prove two implementations equal. That is a departure from a stated requirement and it is the owner's to accept at merge; the pull request says so in its first lines. The way to end it is one implementation: this module becomes the source and the private repository takes it in byte for byte under a hash test, as it already does for other vendored code. That is a change to reviewed code in another repository and is filed as its own ticket, not done here.

Until then, what holds the port to the original:

- `src/dispatch.test.ts` carries a table of inputs with the verdict the **original** functions gave for each, generated by running the originals (Measured at port time; the table records the original's commit). The port must give the same verdicts. The table covers: a valid envelope; each header line altered, reordered or missing; an empty payload; trailing and leading white space; CRLF; a valid result; each of the seven lines altered; six and eight lines; each state; untrimmed, empty, CR, U+2028 and U+2029 checkpoint values.
- A randomized comparison run at port time, outside this repository because it needs the original: both implementations are given the same generated inputs (valid forms with one random edit each, and random strings), and every disagreement other than the one named below fails the run. The pull request reports the seed, the count and the result. It is evidence about the commit it ran on and nothing later.
- The header comment of `src/dispatch.ts` names the original and says the table is regenerated when the original changes.

**One deliberate difference.** The original envelope pattern accepts `TO:` only when it is one of a fixed list of recipient names. This repository is public and its rules keep agent names out of it, so the ported pattern accepts `TO: ` followed by `[a-z][a-z0-9-]{0,63}`. The gate then requires `TO` to equal this server's own agent name (section 3.4), so on a host whose agent is in the original's list the two agree on every envelope addressed to that agent. The difference that remains: an envelope addressed to some other name parses here and not in the original; the gate refuses every response to it under the identity checks, where the poller would have accepted a `PAYLOAD_MISSING` result. Such an envelope is not built by the sender's server. This is recorded as an accepted limitation, and the table marks the rows where the difference shows.

SHA-256 is Web Crypto (`crypto.subtle.digest`), present in Bun and in Node 22, which the tests run under.

## 5. Failure modes considered

| Case | What happens |
| --- | --- |
| The pre-post GET fails or times out | Refused, nothing posted (3.3, case 1). Cost: an ordinary response cannot be posted while reads fail. A post in that state would most likely fail too. |
| The body, or a field the identity checks read, changes between the GET and the POST | Read, in the bus server's source at its `main` (commit `104bd00`): seven statements update a stored request, and each sets only its status, its response count and its timestamps. None writes `body`, `client_ref`, `target_agent_id`, `max_responses` or `request_type`, and no route accepts an edit of a request. So in that source the fields this gate reads cannot change after the request is created, and the check and the post see the same request. **UNKNOWN**: that the deployed bus is that commit; this repository cannot establish it. If the bus ever gains a route that edits a request, this gate needs a conditional post from the bus, and that is the bus-side build of section 2. |
| A third party posts a request that starts with the header and is not a real dispatch | It is treated as a dispatch: prose is refused, and no response is acceptable unless the identity checks of 3.4 hold. The request cannot be answered through this server. Accepted: answering it in prose is the failure this ticket exists to stop, and the header is not something ordinary mail starts with. |
| A party other than the dispatch sender posts a request that passes every identity check this server can make | It is handled as a dispatch and a canonical result for it can be posted. The poller's check of the requester is the one identity check not made here (3.4). The response it lets through is a well-formed canonical result on a request nobody polls; the slot it spends is that request's own. |
| The body carries text meant to steer the reading model | None of it reaches the offer or the refusal (3.2 bounds). The JSON block shows it as it does today. |
| `MYCELIA_DISPATCH_REPLY_COMMAND` holds something unhelpful | It is shown as text. Host configuration is trusted; nothing is executed. |
| The response body is a canonical result for a different request, or with a different hash | Refused by 3.4, rules 2 and 5. |
| A session already holds a claim | Same decision (3.3). |
| One more GET per response | The bus's read limit has been observed at 120 a minute (Measured outside this repository, 2026-11-21). One read per response does not approach it. |

## 6. What the change touches

| # | Where | What |
| --- | --- | --- |
| 1 | `src/dispatch.ts` (new) | The header test, the three ported parsers, `sha256hex`, the acceptance rule of 3.4, and the fixed wording of the offer and the refusal |
| 2 | `src/dispatch.test.ts` (new), and `test.include` in `vitest.config.ts` | The verdict table of section 4; the acceptance rule; the bounds on the wording; the reviewer's cases |
| 3 | `src/mycelia-client.ts` | `respond` fetches first and applies 3.3; the configured command is read in `fromEnv` |
| 4 | `src/mycelia-client.test.ts` | That a refused response makes one GET and no POST; that an accepted one makes one GET and one POST; that ordinary mail posts as before |
| 5 | `src/index.ts` | The second block in `mycelia_get_request`; the tool descriptions say what happens for a dispatch |
| 6 | `src/index.test.ts` | The second block appears for a dispatch and not otherwise; a refusal reaches the client as `isError` |
| 7 | `scripts/smoke-inspector.mjs` | `fakeReply` serves one dispatch request; cases for the offer, a refused prose response and an accepted canonical one |
| 8 | `README.md`, the first paragraph of `AGENTS.md`, the header of `src/index.ts`, the environment table in the `local-dev` skill | The new behaviour and the new optional variable |

No new dependency. No new tool: the tool count stays eight.

### 6.1 The module's surface

`src/dispatch.ts` exports these, and the tests address them by these names:

```ts
isDispatch(body: unknown): boolean; // 3.1
parseEnvelope(body: unknown): { id: string; to: string; hash: string; payload: string } | null;
parseResult(body: unknown): { state: string; id: string; request: string; hash: string; checkpoint: Checkpoint } | null;
sha256hex(s: string): Promise<string>;
storedIntegrity(body: unknown): Promise<{ verdict: "MISSING" | "MISMATCH" | "INTACT"; env: ReturnType<typeof parseEnvelope> }>;

// `self` is this server's own identity: { agentId: string; agentName: string } (the name in any case).
// `request` is the object the bus returned as data.request, unverified.
judgeResponse(
  requestId: string,
  request: unknown,
  responseBody: unknown,
  self: Self,
): Promise<{ post: true; dispatch: boolean } | { post: false; reason: RefusalReason }>;

// The second block of 3.2, or null when the request is not a dispatch.
dispatchNotice(requestId: string, request: unknown, self: Self, replyCommand: string | undefined): Promise<string | null>;

// The text of a refusal (3.3), under the same bounds as the notice.
refusalText(requestId: string, reason: RefusalReason, replyCommand: string | undefined): string;
```

`RefusalReason` is a closed set of codes, one per rule of 3.3 and 3.4: `REQUEST_UNREADABLE`, `REQUEST_ID_MISMATCH`, `NOT_A_WELL_FORMED_DISPATCH`, `RESPONSE_NOT_A_RESULT`, `RESULT_FOR_ANOTHER_REQUEST`, `RESULT_FOR_ANOTHER_DISPATCH`, `CHECKPOINT_DISAGREES`, `STATE_OR_HASH_DISAGREES`. `judgeResponse` returns `{ post: true, dispatch: false }` for ordinary mail and `{ post: true, dispatch: true }` for an acceptable canonical result.

## 7. Verification beyond the unit tests

- **Smoke** (`npm run smoke`): the real server under the pinned Inspector against the local fake, with the three new cases.
- **A run backwards over recorded dispatches**: every dispatch on the bus addressed to one agent, with its recorded response, is given to the acceptance rule offline; the rule's verdict must match what the sender's record shows (prose refused, canonical accepted). Any dispatch it cannot judge is listed, not skipped. The inputs are private and stay outside this repository; the pull request reports the counts.
- **The parity run** (section 4): one common set of fixtures given to this module and to the original, in an environment that has both. It includes valid results, malformed results, and mismatches of the request id, the dispatch id and the payload hash. Any disagreement other than the one named in section 4 fails the run. Everything committed here is synthetic; the fixtures that come from recorded traffic stay outside this repository.
- **A live run by the author**: this branch's server driven over stdio against the real bus and one isolated test dispatch, without a claim and then with one, and once with the reply-command variable unset: the offer appears; on the unconfigured host the notice says what is missing; a prose response is refused in every case and the request's response count is still zero.
- **The final demonstration, on the real MCP path, not run by the author**: a fresh session of an LLM client, with this branch's server registered in its host, reads a dispatch and sees a usable reply command; a prose attempt leaves the slot free; the canonical reply is posted and the sender reads it through their own connector. An agent inside a session cannot start a second one (`pr-flow`, 4a), so the owner starts that session. The pull request says which of these were run and by whom.

## 8. Review record

Filled as the rounds happen: the design review, the reviewer's adversarial cases, and each audit round with its commit and what it changed.

**Round 1, design review, 2026-12-14: fail, four findings. Each was checked against the sources before the design changed.**

1. High: the stored request's identity was not checked (a fetched request with another id, or an envelope that disagrees with the request's own fields, could pass). Confirmed against the poller, which makes these checks before it reads any response. Fixed: 3.3 case 1 and the identity checks at the head of 3.4.
2. High: the request could change between the check and the post. Checked in the bus server's source: no statement or route changes the fields the gate reads. Section 5 now states that as read, and states what is not known (the deployed commit).
3. High: a port is not reuse, against the ticket's own line. Correct, and not removable inside this build. Section 4 now says so plainly, hands the departure to the owner at merge, adds a randomized comparison at port time, and names the one-implementation follow-up as its own ticket.
4. Medium: the failed-fetch refusal could echo upstream text. Fixed: 3.3 case 1 fixes the wording and bounds the one variable part.

**Round 2, design review, 2026-12-14: fail, three findings.** Two failed rounds in a row, so the ticket's goal was re-read before this repair.

1. High: the port departs from the ticket's reuse line. Unchanged from round 1 and answered there: it cannot be removed inside this build, it is the owner's to accept at merge, and the one-implementation follow-up is its own ticket. The reviewer's other remedy, moving the gate beside the original, contradicts the plan this build follows.
2. High: a request id that is not a canonical UUID could pass. Confirmed against the poller. Fixed: the first identity check of 3.4.
3. Medium: with the command variable unset the offer named no command. Fixed as the reviewer's first remedy: the variable is a stated host precondition (3.2), and an unconfigured host is told so in fixed words.

No third design round was run. Its only open subject would be finding 1, which a design edit cannot change. The two repairs are exercised by the reviewer's adversarial cases and by the audit of the code.

**After the first build: one change from the author's live run and one from a review note.** The live run showed the block for a request that is not a well-formed dispatch saying both that no response would be posted and how to answer it; the command is no longer given there (3.2). A review note asked that the command be checked from the server's own runtime before it is shown as usable, with a test under different HOME values; that is 3.2a, tested with a replaced probe and with two real home folders. Neither was put through a further design round; both are in the code the audit reads.

**Round 3, first audit of the code (head `6b7ee1f`), 2026-12-14: fail, four findings.**

1. High: the read-then-post race. The reviewer's tests-mode case 15, restated. Not changed: the bus has no conditional write, and section 5 accepts this. It is the owner's to accept at merge.
2. High: the parsers are a port. As in rounds 1 and 2; the owner's to accept at merge; the one-implementation follow-up is filed.
3. Medium: a resolved program path with a space was shown unquoted, so the shell would not run the checked file. Reproduced. Fixed: 3.2a's literal-path rule, with tests; a test of mine for it then found that the program word was cut at characters a shell does not cut at, fixed with it.
4. Medium: the smoke's fake API accepted any response to its dispatch, so the "canonical result is posted" case could pass on a body the sender would reject. Reproduced. Fixed: the fake accepts only the canonical result for its dispatch and answers anything else 422.

**A second review correction, the same hour:** 3.2a had been described as readiness and is only executable discovery. 3.2b separates the two, adds the host's list of needed files with the reviewer's case (program present, credential source absent under this HOME) as a test, and records what remains unchecked.
