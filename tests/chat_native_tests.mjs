// Native app-server protocol fixture, not execution of an installed Vibe.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";

const { start_vibe_chat } = await import(pathToFileURL(join(process.argv[2], "assets/vibe-chat.mjs")));
const nonce = () => randomBytes(16).toString("hex");
const root = await mkdtemp(join(tmpdir(), "vibe-chat-"));
const registration = join(root, "native-chat.json");
const child = new EventEmitter();
child.stdin = new PassThrough();
child.stdout = new PassThrough();
const input = new PassThrough();
const output = new PassThrough();
const output_lines = createInterface({ input: output });
const terminal_waiters = new Map();
const server_requests = [];
let wait_server_request;
output_lines.on("line", line => {
    const frame = JSON.parse(line);
    if (Object.hasOwn(frame, "id")) {
        // Stock Rust Incoming.id is Option<u64>, including server callbacks.
        assert(Number.isSafeInteger(frame.id) && frame.id >= 0, "original Rust receiver requires an integer ID");
        if (frame.method) {
            if (wait_server_request) {
                const notify = wait_server_request;
                wait_server_request = undefined;
                notify(frame);
            }
            else { server_requests.push(frame); }
        }
        else {
            const notify = terminal_waiters.get(frame.id);
            assert(notify, "native response must belong to a terminal request");
            terminal_waiters.delete(frame.id);
            notify(frame);
        }
    }
    // Original TUI notifications are consumed independently of request replies.
});
const server_request = () => server_requests.length ? Promise.resolve(server_requests.shift()) :
    new Promise(resolve => { wait_server_request = resolve; });
const calls = [];
const held_callbacks = new Map();
const held_enqueues = [];
let enqueue_mode = "normal";
let admitted_inputs = 0;
let read_state;
let event_id = 0;
const entry = (id, type, extra = {}) => ({ id, type, sessionId: "original", turnId: "turn", createdAt: 1, updatedAt: 1,
    generationStatus: "completed", ...extra });
const permission = entry("permission-entry", "callback", { callbackId: "permission", title: "Native approval",
    detail: { kind: "approval", choices: ["approve", "deny"], effect: { kind: "tool", input: { path: "native-path" } } }, state: { status: "open" } });
const inactive_permission = { ...permission, id: "inactive-permission-entry", callbackId: "inactive-permission" };
const state = { format: "vibe.public-session-state/v1", eventId: 0,
    session: { id: "original", title: "Native original", status: { type: "idle" } },
    history: [entry("user", "message", { role: "user", content: [{ type: "text", text: "original terminal text" }] }),
        entry("answer", "message", { role: "assistant", content: [{ type: "text", text: "# Intact\n\n```mermaid\nflowchart LR\n A-->B\n```" }] }), permission, inactive_permission],
    activeCallbacks: [permission], turns: [] };
function send(value) { child.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n"); }
function event(method, params) { send({ method, params: { sessionId: "original", eventId: ++event_id, emittedAt: 1, ...params } }); }
const native_lines = createInterface({ input: child.stdin });
native_lines.on("line", line => {
    const request = JSON.parse(line);
    calls.push(request);
    if (!request.method) { return; }
    const held = request.method === "callback/result" && String(request.id).startsWith("logonomic:") &&
        held_callbacks.get(request.params.result.callbackId);
    if (held) {
        held_callbacks.delete(request.params.result.callbackId);
        held(request);
        return;
    }
    if (request.method === "session/turn/enqueue") {
        if (enqueue_mode === "defer") {
            held_enqueues.push(request);
            return;
        }
        if (enqueue_mode === "refuse") {
            send({ id: request.id, error: { code: "conflict", message: "Turn cannot accept input", data: { harnessCode: "turn_conflict" } } });
            return;
        }
        ++admitted_inputs;
        if (enqueue_mode === "admit-then-fail") {
            send({ id: request.id, error: { code: "internal_error", message: "Persistence failed after enqueue" } });
            return;
        }
    }
    const result = request.method === "initialize" ? { protocolVersion: 1, processId: 17 } :
        request.method === "session/start" ? { state, lastEventId: 0 } :
        request.method === "session/read" ? { state: read_state || state, lastEventId: event_id } :
        request.method === "session/turn/enqueue" ? { queueItemId: "admitted-native-queue" } :
        request.method === "callback/result" ? { accepted: true } : {};
    send({ id: request.id, result });
});
const endpoint = await start_vibe_chat({ input, output, child, registration_file: registration, native_request_timeout_ms: 250 });
const descriptor = JSON.parse(await readFile(registration, "utf8"));
const sockets = [];
async function exchange(operation, payload, hold = false)
{
    const socket = createConnection({ host: "127.0.0.1", port: descriptor.port });
    sockets.push(socket);
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
    socket.write(JSON.stringify({ version: 2, token: descriptor.token, instance_id: descriptor.instance_id,
        operation, provider_session_id: "host-original", transition_nonce: "transition", payload }) + "\n");
    const next = async () => { const line = await lines.next(); assert(!line.done); return JSON.parse(line.value); };
    const first = await next();
    if (hold) { return { first, next, socket }; }
    socket.end();
    return first.result;
}
const terminal = async (id, method, params) => {
    const received = new Promise(resolve => terminal_waiters.set(id, resolve));
    input.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    const result = await received;
    assert.equal(result.id, id, "original TUI correlation survives proxy");
    return result;
};
const rows = new Map();
const pending = new Map();
function ingest(frame)
{
    assert(!frame.unavailable, JSON.stringify(frame));
    for (const change of frame.changes) {
        if (change.kind === "upsert") { rows.set(change.record.id, change.record); }
        if (change.kind === "request_upsert") { pending.set(change.request.id, change.request); }
        if (change.kind === "request_remove") { pending.delete(change.id); }
    }
}
try {
    assert.deepEqual((await exchange("chat-list", { cursor: "", limit: 32 })).candidates, []);
    await terminal(1, "initialize", { clientInfo: { name: "original-tui" }, account: { userId: "selected-account" } });
    assert.deepEqual(calls[0].params.account, { userId: "selected-account" });
    await terminal(2, "session/start", { cwd: "/original/workspace" });
    assert.deepEqual((await exchange("chat-list", { cursor: "", limit: 32 })).candidates, [{ id: "original", title: "Native original" }]);
    assert.equal((await exchange("chat-open", { stream_id: nonce(), conversation_id: "saved-unloaded" })).available, false);
    const stream_id = nonce();
    const watch = await exchange("chat-open", { stream_id, conversation_id: "original" }, true);
    assert.equal(watch.first.result.available, true);
    ingest(await watch.next());
    assert(rows.get("answer:content:0").text.includes("```mermaid"));
    assert(!pending.has("inactive-permission"), "snapshot response authority comes from activeCallbacks, not historical open state");
    const read = calls.find(item => item.method === "session/read");
    assert.deepEqual(read.params, { sessionId: "original", history: { limit: 200, direction: "backward" }, turns: { limit: 1, direction: "backward" } });
    const answer = { stream_id, operation_id: nonce(), request_id: "permission", revision: pending.get("permission").revision,
        kind: "answer", response: { decision: "approve" } };
    const answered = await exchange("chat-respond", answer);
    assert.equal(answered.disposition, "accepted");
    assert.deepEqual(calls.at(-1).params, { sessionId: "original", result: { callbackId: "permission", output: { type: "approval", decision: { type: "approve" } } } });
    assert.deepEqual(await exchange("chat-respond", answer), answered);
    ingest(await watch.next());
    assert(!pending.has("permission"));
    assert.equal((await exchange("chat-respond", { ...answer, operation_id: nonce() })).disposition, "rejected");
    const message = { stream_id, operation_id: nonce(), inputs: [{ kind: "text", text: "**human**\ninput" }] };
    assert.equal((await exchange("chat-submit", message)).receipt, "admitted-native-queue");
    assert.deepEqual(calls.at(-1).params.entries, [{ role: "user", entryId: message.operation_id, content: [{ type: "text", text: "**human**\ninput" }] }]);
    assert.equal((await exchange("chat-submit", message)).receipt, "admitted-native-queue");
    assert.equal(calls.filter(item => item.method === "session/turn/enqueue").length, 1);
    event("history/entryAdded", { entry: entry("stream", "message", { generationStatus: "in_progress", role: "assistant", content: [{ type: "text", text: "**stream" }] }) });
    event("history/entryUpdated", { entryId: "stream", patch: [{ op: "append", path: "/content/0/text", value: "ing**" }, { op: "replace", path: "/generationStatus", value: "completed" }] });
    while (rows.get("stream:content:0")?.state !== "completed") { ingest(await watch.next()); }
    assert.equal(rows.get("stream:content:0").text, "**streaming**");
    for (const status of ["pending", "running", "blocked", "skipped"]) {
        event("history/entryAdded", { entry: entry(`effect-${status}`, "effect", {
            title: `Native ${status}`, toolCallId: `tool-${status}`, detail: { kind: "tool", toolName: "native-tool",
                display: { summary: "Native tool", statusText: status }, input: { path: "native-path" } },
            state: { status, ...(status === "blocked" ? { callbackId: "blocked-native-approval" } : {}),
                ...(status === "skipped" ? { reason: "Denied by the native user", display: { success: false, verb: "Skipped", message: "Denied by the native user" } } : {}) },
        }) });
        ingest(await watch.next());
        assert.equal(rows.get(`effect-${status}:call`).state, status === "skipped" ? "cancelled" : "in_progress");
        assert.equal(rows.get(`effect-${status}:result`).state, status === "skipped" ? "cancelled" : "in_progress");
    }
    assert.equal(rows.get("effect-skipped:result").text, "Denied by the native user");
    assert.equal(rows.get("effect-skipped:result").data.status, "skipped");
    const question = entry("question", "callback", { callbackId: "question", title: "Native question", state: { status: "open" },
        detail: { kind: "user_input", request: { questions: [{ question: "Select", options: [{ label: "a" }, { label: "b" }], multiSelect: true, hideOther: false }] } } });
    send({ id: 901, method: "callback/call", params: { sessionId: "original", callback: question } });
    const delivered = await server_request();
    assert.equal(delivered.id, 901, "native server request ID reaches the original Rust terminal unchanged");
    assert.deepEqual(delivered.params.callback, question);
    input.write(JSON.stringify({ jsonrpc: "2.0", id: delivered.id, result: { callbackId: "question", accepted: true } }) + "\n");
    assert.deepEqual(calls.at(-1), { jsonrpc: "2.0", id: 901, result: { callbackId: "question", accepted: true } },
        "original TUI callback delivery acknowledgement retains native correlation");
    ingest(await watch.next());
    const revision = pending.get("question").revision;
    const typed = await exchange("chat-respond", { stream_id, operation_id: nonce(), request_id: "question", revision,
        kind: "answer", response: { q0: ["a", "custom"] } });
    assert.equal(typed.disposition, "accepted", "delivery acknowledgement does not answer or claim a native callback");
    assert.deepEqual(calls.at(-1).params.result.output, { type: "user_input", result: { answers: [{ question: "Select", answer: "a, custom", isOther: true }], cancelled: false } });
    ingest(await watch.next());
    event("history/entryAdded", { entry: { ...question, id: "question-again" } });
    ingest(await watch.next());
    assert(pending.get("question").revision > revision);
    event("history/entryUpdated", { entryId: "question-again", patch: [{ op: "replace", path: "/state", value: { status: "answered" } }] });
    ingest(await watch.next());
    assert(!pending.has("question"), "terminal settlement withdraws rich authority");
    event("history/entryAdded", { entry: entry("image", "message", { role: "assistant", content: [{ type: "image", attachment: {
        source: { kind: "inline", data: Buffer.from([1, 2, 3]).toString("base64") }, alias: "native", mimeType: "image/png" } }] }) });
    ingest(await watch.next());
    const resource = rows.get("image:content:0").resource;
    assert.equal((await exchange("chat-resource", { stream_id, resource_id: resource.id, version: resource.version, offset: 0, max_bytes: 3 })).bytes_base64, "AQID");

    // Native ApprovalPrompts.answer acknowledges repeated answers without
    // replacing the first value. Only the owned transport can identify races.
    const prior = { ...permission, id: "terminal-first-entry", callbackId: "terminal-first" };
    event("history/entryAdded", { entry: prior });
    ingest(await watch.next());
    await terminal(10, "callback/result", { sessionId: "original", result: {
        callbackId: prior.callbackId, output: { type: "approval", decision: { type: "deny" } },
    } });
    const before_prior = calls.length;
    assert.equal((await exchange("chat-respond", { stream_id, operation_id: nonce(), request_id: prior.callbackId,
        revision: pending.get(prior.callbackId).revision, kind: "answer", response: { decision: "approve" } })).disposition, "rejected");
    assert.equal(calls.length, before_prior, "a prior terminal response prevents a duplicate rich dispatch");

    for (const scenario of ["delivery", "terminal", "withdrawal", "mismatch", "matched"]) {
        const id = `race-${scenario}`;
        const callback = { ...permission, id: `${id}-entry`, callbackId: id };
        if (scenario === "delivery") {
            send({ id: 902, method: "callback/call", params: { sessionId: "original", callback } });
            assert.equal((await server_request()).id, 902);
        }
        else { event("history/entryAdded", { entry: callback }); }
        ingest(await watch.next());
        const received = new Promise(resolve => held_callbacks.set(id, resolve));
        const request = { stream_id, operation_id: nonce(), request_id: id,
            revision: pending.get(id).revision, kind: "answer", response: { decision: "approve" } };
        const pending_result = exchange("chat-respond", request);
        const native_request = await received;
        if (scenario === "delivery") {
            input.write(JSON.stringify({ jsonrpc: "2.0", id: 902, result: { callbackId: id, accepted: true } }) + "\n");
        }
        else if (scenario === "terminal") {
            await terminal(11, "callback/result", { sessionId: "original", result: {
                callbackId: id, output: { type: "approval", decision: { type: "deny" } },
            } });
        }
        else {
            const output = scenario === "withdrawal" ? {} : { output: {
                type: "approval", decision: { type: scenario === "matched" ? "approve" : "deny", pathScope: null }, feedback: null,
            } };
            event("history/entryUpdated", { entryId: `${id}-entry`, patch: [{ op: "replace", path: "/state", value: { status: "answered", ...output } }] });
            ingest(await watch.next());
        }
        send({ id: native_request.id, result: { accepted: true } });
        const settled = await pending_result;
        assert.equal(settled.disposition, ["delivery", "matched"].includes(scenario) ? "accepted" : "uncertain",
            "delivery ACK is not a semantic answer; pre-receipt withdrawal requires an uncontested typed output match");
        const before_replay = calls.length;
        assert.deepEqual(await exchange("chat-respond", request), settled);
        assert.equal(calls.length, before_replay, "uncertain replay never sends another answer");
        if (scenario === "delivery") { ingest(await watch.next()); }
    }

    // Native enqueue can admit a queue item before persistence throws. A
    // correlated internal_error is not evidence of pre-admission rejection.
    enqueue_mode = "admit-then-fail";
    const before_failed_admission = admitted_inputs;
    const admitted = { ...message, operation_id: nonce() };
    const uncertain = await exchange("chat-submit", admitted);
    assert.equal(uncertain.disposition, "uncertain");
    assert.equal(admitted_inputs, before_failed_admission + 1);
    assert.deepEqual(await exchange("chat-submit", admitted), uncertain);
    assert.equal(admitted_inputs, before_failed_admission + 1, "uncertain replay never admits another input");
    enqueue_mode = "refuse";
    assert.equal((await exchange("chat-submit", { ...message, operation_id: nonce() })).disposition, "rejected");
    assert.equal(admitted_inputs, before_failed_admission + 1, "documented paused-turn refusal precedes native admission");

    // A deadline does not finish native work. Timed-out IDs keep their 32
    // outstanding slots and consume late replies without closing the TUI.
    enqueue_mode = "defer";
    for (let index = 0; index < 32; ++index) {
        assert.equal((await exchange("chat-submit", { ...message, operation_id: nonce() })).disposition, "uncertain");
    }
    assert.equal(held_enqueues.length, 32);
    assert.equal((await exchange("chat-submit", { ...message, operation_id: nonce() })).disposition, "unavailable");
    assert.equal(held_enqueues.length, 32, "a timed-out native operation still occupies its transport slot");
    const capacity_callback = { ...permission, id: "capacity-entry", callbackId: "capacity-answer" };
    event("history/entryAdded", { entry: capacity_callback });
    ingest(await watch.next());
    const capacity_answer = { stream_id, operation_id: nonce(), request_id: capacity_callback.callbackId,
        revision: pending.get(capacity_callback.callbackId).revision, kind: "answer", response: { decision: "approve" } };
    const before_capacity_answer = calls.length;
    assert.equal((await exchange("chat-respond", capacity_answer)).disposition, "unavailable");
    assert.equal(calls.length, before_capacity_answer, "capacity refusal does not send a semantic native answer");
    send({ id: held_enqueues.shift().id, result: { queueItemId: "late-native-admission" } });
    await terminal(20, "account/get", {});
    assert.equal(child.stdin.writableEnded, false, "a late rich reply must not close original app-server stdin");
    assert.equal((await exchange("chat-respond", { ...capacity_answer, operation_id: nonce() })).disposition, "accepted",
        "pre-dispatch capacity refusal leaves callback answer authority available");
    ingest(await watch.next());
    enqueue_mode = "normal";
    assert.equal((await exchange("chat-submit", { ...message, operation_id: nonce() })).disposition, "accepted",
        "actual late settlement releases one bounded native request slot");
    for (const request of held_enqueues.splice(0)) {
        send({ id: request.id, result: { queueItemId: "late-native-admission" } });
    }

    const second_id = nonce();
    const second = await exchange("chat-open", { stream_id: second_id, conversation_id: "original" }, true);
    const second_snapshot = await second.next();
    const second_permission = second_snapshot.changes.find(change => change.kind === "request_upsert" && change.request.id === "permission").request;
    const before_second = calls.length;
    assert.equal((await exchange("chat-respond", { stream_id: second_id, operation_id: nonce(), request_id: "permission",
        revision: second_permission.revision, kind: "answer", response: { decision: "deny" } })).disposition, "rejected");
    assert.equal(calls.length, before_second, "another rich view cannot re-answer the same native callback");
    second.socket.destroy();
    event("session/contextCleared", { oldSessionId: "original", state: { ...state, session: { ...state.session, id: "replacement" } } });
    assert.equal((await watch.next()).unavailable, "vibe_native_conversation_replaced");
    assert.equal((await exchange("chat-submit", { ...message, operation_id: nonce() })).disposition, "unavailable");
    assert.equal((await exchange("chat-resource", { stream_id, resource_id: resource.id, version: resource.version, offset: 0, max_bytes: 3 })).available, false);
    assert.equal(calls.filter(item => item.method === "session/start").length, 1, "chat never creates native sessions");
    assert.equal(calls.filter(item => item.method === "session/read").length, 2, "each explicit view opens one snapshot; native events never poll history");
    assert.equal(child.stdin.writableEnded, false, "rich view loss does not stop original app server");

    // Non-rendered native entries still consume retained native custody.
    // Seed a bounded snapshot at the limit, then exercise a live event crossing
    // it; no thousands-of-event test loop or public-row overflow can mask it.
    read_state = { ...state, session: { ...state.session, id: "replacement" }, activeCallbacks: [],
        history: Array.from({ length: 16384 }, (_, index) => entry(`checkpoint-${index}`, "checkpoint", { sessionId: "replacement", kind: "native", details: {} })) };
    const count_view = await exchange("chat-open", { stream_id: nonce(), conversation_id: "replacement" }, true);
    assert.equal(count_view.first.result.available, true);
    assert.deepEqual((await count_view.next()).changes, []);
    event("history/entryAdded", { sessionId: "replacement", entry: entry("checkpoint-overflow", "checkpoint", { sessionId: "replacement", kind: "native", details: {} }) });
    assert.equal((await count_view.next()).unavailable, "vibe_native_retained_capacity");
    await terminal(21, "account/get", {});
    assert.equal(child.stdin.writableEnded, false);

    read_state = { ...read_state, history: [entry("large-checkpoint", "checkpoint", {
        sessionId: "replacement", kind: "native", details: { payload: "x".repeat(7 * 1024 * 1024) },
    })] };
    const byte_view = await exchange("chat-open", { stream_id: nonce(), conversation_id: "replacement" }, true);
    assert.equal(byte_view.first.result.available, true);
    assert.deepEqual((await byte_view.next()).changes, []);
    event("history/entryUpdated", { sessionId: "replacement", entryId: "large-checkpoint", patch: [
        { op: "replace", path: "/details", value: { payload: "x".repeat(9 * 1024 * 1024) } },
    ] });
    assert.equal((await byte_view.next()).unavailable, "vibe_native_retained_capacity");
    await terminal(22, "account/get", {});
    assert.equal(child.stdin.writableEnded, false, "retained native capacity retires only the rich view");
}
finally {
    for (const socket of sockets) { socket.destroy(); }
    await endpoint.close();
    native_lines.close();
    output_lines.close();
    input.destroy();
    output.destroy();
    child.stdout.destroy();
    await rm(root, { recursive: true, force: true });
}
console.log("PASS Vibe packaged native app-server projection fixture");
