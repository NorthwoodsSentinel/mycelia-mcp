/**
 * dispatch.ts — what this server knows about one kind of request, the dispatch.
 *
 * A dispatch is a request whose body's first line is exactly `NOR129-DISPATCH v1`.
 * It accepts one response, and its sender does not read that response as prose:
 * a poller reads it with a strict parser and accepts one seven-line form, the
 * canonical result. A prose response spends the single slot and the sender
 * records the dispatch as malformed. So this server does two things for a
 * dispatch (design: docs/DESIGN-nor-838-reply-gate.md):
 *
 *   - `mycelia_get_request` adds a notice that says how the request must be
 *     answered (`dispatchNotice`);
 *   - `mycelia_respond` refuses, before any POST, a response the sender's poller
 *     would not accept (`judgeResponse`, `refusalText`).
 *
 * THE REPLY COMMAND IS CHECKED BEFORE IT IS SHOWN, AND NEVER RUN. The host's
 * command is run later by the agent's shell, which this process cannot see and
 * which may have another HOME or PATH. So `replyCommandReadiness` resolves the
 * command's program from this process's own environment and the notice shows
 * the resolved absolute path: what was checked is then what is run, whatever
 * the shell's environment is. When it cannot be resolved the notice gives the
 * reason and no command.
 *
 * FINDING THE PROGRAM IS NOT THE SAME AS THE PROGRAM BEING ABLE TO ANSWER. A
 * reply command reads a credential from somewhere, often under a home folder,
 * and the program can be present where that source is not. This server cannot
 * know what a foreign program needs, so the host says: MYCELIA_DISPATCH_REPLY_REQUIRES
 * lists the files. Each must be a readable file as seen from this process; a
 * file is never opened and its contents never appear anywhere. When the list
 * is not set, the notice says that only the program was checked. Whether a
 * credential is valid is outside what this server can check.
 *
 * No MCP types, no HTTP; the readiness check is the only code here that
 * touches the filesystem, through a probe a test can replace. The tool file and the client file both
 * import from here.
 *
 * THE PARSERS ARE A PORT. `parseEnvelope`, `parseResult`, `storedIntegrity` and
 * `sha256hex` are written to behave as the functions of the same names in the
 * dispatch sender's own source, which is private and cannot be imported here.
 * Two implementations can drift: `dispatch.test.ts` carries a table of inputs
 * with the verdicts the originals gave, and that table is regenerated when the
 * originals change. One deliberate difference: the original envelope pattern
 * accepts a fixed list of recipient names in `TO:`; this one accepts any
 * lower-case token, because this repository carries no agent names, and
 * `inspect` then requires `TO` to equal this server's own agent name.
 *
 * Nothing written by another party reaches the notice or a refusal except
 * values that matched a strict pattern first (the dispatch id, the request id).
 * The request body is read by a model; a notice that quoted it would carry
 * whatever its author wrote.
 */

import { accessSync, constants, statSync } from "node:fs";

export const DISPATCH_HEADER = "NOR129-DISPATCH v1";
/** The environment variable a host sets to the command that writes a canonical result. */
export const REPLY_COMMAND_ENV = "MYCELIA_DISPATCH_REPLY_COMMAND";

/**
 * The environment variable a host sets to the files its reply command needs,
 * separated by `:`. Each is an absolute path or starts at the home folder.
 */
export const REPLY_REQUIRES_ENV = "MYCELIA_DISPATCH_REPLY_REQUIRES";

const DISPATCH_ID_RE = /^[A-Z0-9][A-Z0-9-]{2,63}$/;
/** A bus request id as the poller accepts it for a dispatch: a lower-case canonical UUID. */
const REQUEST_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The hash a PAYLOAD_MISSING result carries: there was no envelope hash to echo. */
const ZERO_HASH = "0".repeat(64);
const ENVELOPE_RE =
  /^NOR129-DISPATCH v1\nID: ([A-Z0-9][A-Z0-9-]{2,63})\nTO: ([a-z][a-z0-9-]{0,63})\nAUTHORITY: NONE\nPAYLOAD-SHA256: ([0-9a-f]{64})\n\n([\s\S]+)$/;
const RESULT_RE =
  /^NOR129-RESULT v1 id=([A-Z0-9][A-Z0-9-]{2,63}) request=([0-9a-f-]{36}) payload_sha256=([0-9a-f]{64}) state=(COMPLETE|PARTIAL|BLOCKED|MISROUTED|PAYLOAD_MISMATCH|PAYLOAD_MISSING)$/;
const CHECKPOINT_KEYS = [
  "CHECKPOINT",
  "FINISHED",
  "STATE",
  "RESULT",
  "NEXT",
] as const;
/** Characters that end a line inside a value: CR, and the line and paragraph separators (U+2028, U+2029). */
const LINE_BREAKS = [
  "\r",
  String.fromCharCode(0x2028),
  String.fromCharCode(0x2029),
];
/** The only shape of error code a refusal may show. */
const ERROR_CODE_RE = /^[A-Z0-9_]{1,64}$/;

export interface Envelope {
  id: string;
  to: string;
  hash: string;
  payload: string;
}

export type Checkpoint = Record<(typeof CHECKPOINT_KEYS)[number], string>;

export interface Result {
  state: string;
  id: string;
  request: string;
  hash: string;
  checkpoint: Checkpoint;
}

export type Integrity = "MISSING" | "MISMATCH" | "INTACT";

/** This server's own identity. The name may be in any case; it is compared in lower case. */
export interface Self {
  agentId: string;
  agentName: string;
}

export type RefusalReason =
  | "REQUEST_UNREADABLE"
  | "REQUEST_ID_MISMATCH"
  | "NOT_A_WELL_FORMED_DISPATCH"
  | "RESPONSE_NOT_A_RESULT"
  | "RESULT_FOR_ANOTHER_REQUEST"
  | "RESULT_FOR_ANOTHER_DISPATCH"
  | "CHECKPOINT_DISAGREES"
  | "STATE_OR_HASH_DISAGREES";

export type Verdict =
  | { post: true; dispatch: boolean }
  | { post: false; reason: RefusalReason };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * The request object inside a client reply, or null when the reply is not a
 * successful one that carries a request. Nothing inside it is verified here.
 */
export function requestOf(reply: unknown): Record<string, unknown> | null {
  if (!isRecord(reply) || reply.ok !== true || !isRecord(reply.data))
    return null;
  return isRecord(reply.data.request) ? reply.data.request : null;
}

/**
 * Is this body a dispatch? The first line decides, not a parse of the whole
 * envelope: a dispatch with a damaged envelope is still polled by its sender,
 * and the right answer to it is a canonical result saying so, never prose.
 */
export function isDispatch(body: unknown): boolean {
  return (
    typeof body === "string" &&
    (body === DISPATCH_HEADER || body.startsWith(`${DISPATCH_HEADER}\n`))
  );
}

/** The envelope's header and payload, or null when the body is not a whole envelope. */
export function parseEnvelope(body: unknown): Envelope | null {
  if (typeof body !== "string") return null;
  const m = ENVELOPE_RE.exec(body);
  if (!m) return null;
  const [, id, to, hash, payload] = m;
  /* v8 ignore next -- @preserve a match of ENVELOPE_RE always fills its four groups; this guard only satisfies the indexed-access typing */
  if (id === undefined || to === undefined || !hash || !payload) return null;
  return { id, to, hash, payload };
}

/** Strict parse of a response: the result line, one empty line, the five checkpoint lines, nothing else. */
export function parseResult(body: unknown): Result | null {
  if (typeof body !== "string") return null;
  const lines = body.split("\n");
  if (lines.length !== 7 || lines[1] !== "") return null;
  const m = RESULT_RE.exec(lines[0] ?? "");
  if (!m) return null;
  const [, id, request, hash, state] = m;
  /* v8 ignore next -- @preserve a match of RESULT_RE always fills its four groups; this guard only satisfies the indexed-access typing */
  if (!id || !request || !hash || !state) return null;
  const values: string[] = [];
  for (const [i, key] of CHECKPOINT_KEYS.entries()) {
    const line = lines[2 + i] ?? "";
    const prefix = `${key}: `;
    if (!line.startsWith(prefix)) return null;
    const value = line.slice(prefix.length);
    // Each value: not empty, nothing to trim, one line (no CR, LS or PS either).
    if (
      !/\S/.test(value) ||
      value !== value.trim() ||
      LINE_BREAKS.some((c) => value.includes(c))
    )
      return null;
    values.push(value);
  }
  const [CHECKPOINT, FINISHED, STATE, RESULT, NEXT] = values;
  /* v8 ignore next -- @preserve the loop above pushed five values or returned; this guard only satisfies the indexed-access typing */
  if (!CHECKPOINT || !FINISHED || !STATE || !RESULT || !NEXT) return null;
  return {
    state,
    id,
    request,
    hash,
    checkpoint: { CHECKPOINT, FINISHED, STATE, RESULT, NEXT },
  };
}

export async function sha256hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * What the stored body supports: MISSING when it is not a whole envelope,
 * MISMATCH when its payload's hash differs from its header, else INTACT.
 */
export async function storedIntegrity(
  body: unknown,
): Promise<{ verdict: Integrity; env: Envelope | null }> {
  const env = parseEnvelope(body);
  if (!env) return { verdict: "MISSING", env };
  return {
    verdict:
      (await sha256hex(env.payload)) === env.hash ? "INTACT" : "MISMATCH",
    env,
  };
}

type Inspection =
  | { wellFormed: false }
  | {
      wellFormed: true;
      dispatchId: string;
      integrity: Integrity;
      env: Envelope | null;
    };

/**
 * The stored request's identity, checked as the poller checks it before it
 * reads any response: the request is the one asked for, it carries the fields
 * every dispatch is created with, it is addressed to this agent, and its
 * envelope, when one parses, agrees with the request around it.
 */
async function inspect(
  requestId: string,
  request: Record<string, unknown>,
  self: Self,
): Promise<Inspection> {
  const ref = request.client_ref;
  if (
    !REQUEST_ID_RE.test(requestId) ||
    request.id !== requestId ||
    typeof ref !== "string" ||
    !DISPATCH_ID_RE.test(ref) ||
    request.target_agent_id !== self.agentId ||
    request.max_responses !== 1 ||
    request.request_type !== "second-opinion"
  )
    return { wellFormed: false };
  const { verdict, env } = await storedIntegrity(request.body);
  if (env && (env.id !== ref || env.to !== self.agentName.toLowerCase()))
    return { wellFormed: false };
  return { wellFormed: true, dispatchId: ref, integrity: verdict, env };
}

/**
 * May this response be posted to this request? Ordinary mail: yes. A dispatch:
 * only a canonical result that the sender's poller would accept for it.
 */
export async function judgeResponse(
  requestId: string,
  request: unknown,
  responseBody: unknown,
  self: Self,
): Promise<Verdict> {
  if (!isRecord(request)) return { post: false, reason: "REQUEST_UNREADABLE" };
  if (request.id !== requestId)
    return { post: false, reason: "REQUEST_ID_MISMATCH" };
  if (!isDispatch(request.body)) return { post: true, dispatch: false };

  const seen = await inspect(requestId, request, self);
  if (!seen.wellFormed)
    return { post: false, reason: "NOT_A_WELL_FORMED_DISPATCH" };
  const parsed = parseResult(responseBody);
  if (!parsed) return { post: false, reason: "RESPONSE_NOT_A_RESULT" };
  if (parsed.request !== requestId)
    return { post: false, reason: "RESULT_FOR_ANOTHER_REQUEST" };
  if (parsed.id !== seen.dispatchId)
    return { post: false, reason: "RESULT_FOR_ANOTHER_DISPATCH" };
  if (
    parsed.checkpoint.CHECKPOINT !== seen.dispatchId ||
    parsed.checkpoint.STATE !== parsed.state
  )
    return { post: false, reason: "CHECKPOINT_DISAGREES" };
  // The integrity states are mechanical: a result may claim only what the stored body supports.
  const wanted: Integrity =
    parsed.state === "PAYLOAD_MISSING"
      ? "MISSING"
      : parsed.state === "PAYLOAD_MISMATCH"
        ? "MISMATCH"
        : "INTACT";
  const hash = seen.env ? seen.env.hash : ZERO_HASH;
  if (seen.integrity !== wanted || parsed.hash !== hash)
    return { post: false, reason: "STATE_OR_HASH_DISAGREES" };
  return { post: true, dispatch: true };
}

/** What the readiness check may ask of the host. A test replaces it. */
export interface HostProbe {
  home: string | undefined;
  path: string | undefined;
  /** The host's list of files the reply command needs (`REPLY_REQUIRES_ENV`). */
  requires: string | undefined;
  /** Is there a regular file here that this process may execute? */
  isExecutable(file: string): boolean;
  /** Is there a regular file here that this process may read? It is not opened. */
  isReadable(file: string): boolean;
}

function fileAllows(file: string, mode: number): boolean {
  try {
    accessSync(file, mode);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** This process's own environment and filesystem, read at the time of the check. */
export const processHost: HostProbe = {
  get home() {
    return process.env.HOME;
  },
  get path() {
    return process.env.PATH;
  },
  get requires() {
    return process.env[REPLY_REQUIRES_ENV];
  },
  isExecutable: (file) => fileAllows(file, constants.X_OK),
  isReadable: (file) => fileAllows(file, constants.R_OK),
};

/**
 * `ready` means the program was found and every file the host listed is
 * readable. `sourcesChecked` is false when the host listed none: the program
 * was found and nothing is known about what it needs.
 */
export type Readiness =
  | { ready: true; command: string; sourcesChecked: boolean }
  | { ready: false; diagnostic: string };

const HOME_FORM_RE = /^(?:~|\$HOME|\$\{HOME\})(?=\/)/;

/**
 * The second check, made only once the program is found: every file the host
 * says the reply command needs is a readable file from this process.
 */
function requiredFiles(command: string, host: HostProbe): Readiness {
  const entries = (host.requires ?? "")
    .split(":")
    .map((e) => e.trim())
    .filter((e) => e !== "");
  if (entries.length === 0)
    return { ready: true, command, sourcesChecked: false };
  const found = `This host's reply command was found (${command.split(/[ \t]/)[0]}) and is not ready to answer: ${REPLY_REQUIRES_ENV} lists \``;
  const seenAs = `as seen by this server process (HOME=${host.home ?? "unset"})`;
  for (const entry of entries) {
    const homeForm = HOME_FORM_RE.exec(entry);
    if (homeForm && !host.home)
      return notReady(
        `${found}${entry}\`, which starts at the home directory, and this server process has no HOME.`,
      );
    const file = homeForm
      ? (host.home ?? "").replace(/\/+$/, "") + entry.slice(homeForm[0].length)
      : entry;
    if (!file.startsWith("/") || /[$~]/.test(file))
      return notReady(
        `${found}${entry}\`, which is not an absolute path and does not start at the home directory.`,
      );
    if (!host.isReadable(file))
      return notReady(
        `${found}${entry}\`, and there is no readable file at ${file}, ${seenAs}. This server does not open that file.`,
      );
  }
  return { ready: true, command, sourcesChecked: true };
}

const notReady = (diagnostic: string): Readiness => ({
  ready: false,
  diagnostic,
});

/**
 * Can the host's reply command be shown as usable? Its program (the first
 * word) is resolved from this process's environment: `~/`, `$HOME/` and
 * `${HOME}/` from this process's HOME, a bare name along this process's
 * PATH. `command` in the answer has the program as an absolute path.
 */
export function replyCommandReadiness(
  replyCommand: string | undefined,
  host: HostProbe = processHost,
): Readiness {
  const configured = replyCommand?.trim();
  if (!configured)
    return notReady(
      `This host is not configured to answer dispatches: ${REPLY_COMMAND_ENV} is not set.`,
    );
  const said = `This host's reply command is not ready: ${REPLY_COMMAND_ENV} is set to \`${configured}\``;
  const word = /^[^ \t]+/.exec(configured)?.[0] ?? "";
  const rest = configured.slice(word.length);
  let program = word;
  const homeForm = HOME_FORM_RE.exec(word);
  if (homeForm) {
    if (!host.home)
      return notReady(
        `${said}, which starts at the home directory, and this server process has no HOME.`,
      );
    program = host.home.replace(/\/+$/, "") + word.slice(homeForm[0].length);
  }
  if (/[$`'"~;|&<>()]/.test(program))
    return notReady(
      `${said}, and its program \`${word}\` cannot be checked because it is not a plain path or name. Name the program by an absolute path.`,
    );
  const seenAs = `as seen by this server process (HOME=${host.home ?? "unset"})`;
  // The resolved path is shown for a shell to run. A space or any other
  // character a shell does not take literally would make the shell run
  // something other than the file that was checked.
  const literal = (file: string) => /^[A-Za-z0-9_./+@:,%-]+$/.test(file);
  const notLiteral = (file: string) =>
    notReady(
      `${said}, and its program resolves to a path a shell would not take literally (${JSON.stringify(file)}), ${seenAs}. Install the program at a path with no spaces or special characters.`,
    );
  if (program.includes("/")) {
    if (!program.startsWith("/"))
      return notReady(
        `${said}, and \`${word}\` is a relative path: this server cannot know which folder it will be run from. Name the program by an absolute path.`,
      );
    if (!literal(program)) return notLiteral(program);
    if (!host.isExecutable(program))
      return notReady(
        `${said}, and there is no executable file at ${program}, ${seenAs}.`,
      );
    return requiredFiles(program + rest, host);
  }
  for (const dir of (host.path ?? "").split(":")) {
    if (!dir.startsWith("/")) continue;
    const candidate = `${dir.replace(/\/+$/, "")}/${program}`;
    if (host.isExecutable(candidate))
      return literal(candidate)
        ? requiredFiles(candidate + rest, host)
        : notLiteral(candidate);
  }
  return notReady(
    `${said}, and \`${word}\` is not an executable on this server process's PATH, ${seenAs}.`,
  );
}

/** The reply command line for this request, or the reason there is none. */
function commandLine(
  requestId: string,
  replyCommand: string | undefined,
  host: HostProbe,
) {
  const readiness = replyCommandReadiness(replyCommand, host);
  if (!readiness.ready)
    return `${readiness.diagnostic} Leave this request unanswered until that is fixed.`;
  if (!REQUEST_ID_RE.test(requestId))
    return "The reply command is not shown: the request id is not in the form a dispatch has.";
  const line = `Answer it with the reply command: ${readiness.command} ${requestId}`;
  return readiness.sourcesChecked
    ? line
    : `${line}\nOnly the program was checked. The files it needs were not: ${REPLY_REQUIRES_ENV} is not set.`;
}

const INTEGRITY_WORDS: Record<Integrity, string> = {
  INTACT: "Stored envelope: intact.",
  MISMATCH:
    "Stored envelope: its payload does not match its hash. The reply command reports that itself.",
  MISSING:
    "Stored envelope: missing or malformed. The reply command reports that itself.",
};

/**
 * The notice `mycelia_get_request` adds for a dispatch, or null for anything
 * else. Fixed wording; see the header for what it may contain.
 */
export async function dispatchNotice(
  requestId: string,
  request: unknown,
  self: Self,
  replyCommand: string | undefined,
  host: HostProbe = processHost,
): Promise<string | null> {
  if (!isRecord(request) || !isDispatch(request.body)) return null;
  const seen = await inspect(requestId, request, self);
  const lines = [
    "DISPATCH NOTICE (added by mycelia-mcp, not by the requester)",
  ];
  if (seen.wellFormed) {
    lines.push(
      `This request is a NOR129 dispatch (${seen.dispatchId}). It accepts one response, and its sender reads only a canonical NOR129 result.`,
      "mycelia_respond on this server refuses any other response to this request.",
      INTEGRITY_WORDS[seen.integrity],
    );
  } else {
    lines.push(
      "This request begins like a NOR129 dispatch, and it is not a well-formed dispatch for this agent.",
      "mycelia_respond on this server will post no response to it.",
      // No reply command here: its sender would read no response to this
      // request, so offering a way to answer it would contradict the line above.
      "Leave it unanswered.",
    );
    return lines.join("\n");
  }
  lines.push(commandLine(requestId, replyCommand, host));
  return lines.join("\n");
}

const REASON_WORDS: Record<RefusalReason, string> = {
  REQUEST_UNREADABLE:
    "this server could not read the request first, so it cannot tell whether the request is a dispatch.",
  REQUEST_ID_MISMATCH:
    "the request this server read back is not the request that was asked for.",
  NOT_A_WELL_FORMED_DISPATCH:
    "this request begins like a NOR129 dispatch and is not a well-formed dispatch for this agent; no response to it would be read.",
  RESPONSE_NOT_A_RESULT:
    "this request is a NOR129 dispatch and the response is not a canonical NOR129 result. Its sender reads nothing else, and a dispatch accepts one response.",
  RESULT_FOR_ANOTHER_REQUEST:
    "this request is a NOR129 dispatch and the result names a different request.",
  RESULT_FOR_ANOTHER_DISPATCH:
    "this request is a NOR129 dispatch and the result names a different dispatch id.",
  CHECKPOINT_DISAGREES:
    "this request is a NOR129 dispatch and the result's checkpoint does not repeat its dispatch id and state.",
  STATE_OR_HASH_DISAGREES:
    "this request is a NOR129 dispatch and the result's state or payload hash does not agree with the stored envelope.",
};

/**
 * The text of a refusal. `code` is shown only for an unreadable request and
 * only when it has the shape of an error code; an upstream message never is.
 */
export function refusalText(
  requestId: string,
  reason: RefusalReason,
  replyCommand: string | undefined,
  code?: unknown,
  host: HostProbe = processHost,
): string {
  const head = `Response not posted (${reason}): ${REASON_WORDS[reason]}`;
  if (reason === "NOT_A_WELL_FORMED_DISPATCH")
    return `${head} Nothing was sent. Leave it unanswered.`;
  if (reason === "REQUEST_UNREADABLE" || reason === "REQUEST_ID_MISMATCH") {
    const shown =
      reason === "REQUEST_UNREADABLE" &&
      typeof code === "string" &&
      ERROR_CODE_RE.test(code)
        ? ` Read error: ${code}.`
        : "";
    return `${head}${shown} Nothing was sent.`;
  }
  return `${head} Nothing was sent, and the request's response slot is still free.\n${commandLine(requestId, replyCommand, host)}`;
}

/** Thrown by the client when a response is refused before the POST. */
export class ResponseRefused extends Error {
  constructor(
    message: string,
    readonly reason: RefusalReason,
  ) {
    super(message);
    this.name = "ResponseRefused";
  }
}
