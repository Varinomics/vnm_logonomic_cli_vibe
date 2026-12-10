import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { open } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { Native_chat_projection, start_native_chat_endpoint } from "./session_chat_native_endpoint.mjs";

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const copy = value => JSON.parse(JSON.stringify(value));
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const maximum = 16 * 1024 * 1024;
const retained_bytes = 8 * 1024 * 1024;
const retained_entries = 16384;
const accepted = receipt => ({ disposition: "accepted", data: {}, ...(receipt ? { receipt } : {}) });
const rejected = reason => ({ disposition: "rejected", reason });
const unavailable = reason => ({ disposition: "unavailable", reason });

function same_callback_output(actual, expected)
{
    if (actual?.type !== expected.type) {
        return false;
    }
    if (expected.type === "approval") {
        const normalized = copy(actual);
        // Pydantic emits these omitted optional fields as null. No additional
        // grant/decision fields may disappear from the comparison.
        if (normalized.decision?.pathScope === null) {
            delete normalized.decision.pathScope;
        }
        if (normalized.feedback === null) {
            delete normalized.feedback;
        }
        return isDeepStrictEqual(normalized, expected);
    }
    return isDeepStrictEqual(actual, expected);
}
const features = [
    ...["text", "markdown", "reasoning", "tools", "image", "audio", "video", "file", "input_text", "input_image", "input_file", "approval", "form", "choice", "resources"]
        .map(id => ({ id, available: true })),
    { id: "input_audio", available: false, reason: "vibe_native_audio_input_unavailable" },
    { id: "url", available: false, reason: "vibe_callback_contract_has_no_url_request" },
    { id: "widgets", available: false, reason: "vibe_app_server_has_no_mcp_app_action_contract" },
];

// Vibe's native JsonPatchOperation vocabulary includes string/list append.
// Apply only native patches, with no prototype or path traversal authority.
function patched(source, operations)
{
    let result = copy(source);
    for (const operation of operations) {
        if (!object(operation) || !["add", "append", "replace", "remove", "test"].includes(operation.op) ||
            typeof operation.path !== "string" || operation.path !== "" && !operation.path.startsWith("/"))
        {
            throw new Error("vibe_native_patch_invalid");
        }
        const parts = operation.path === "" ? [] : operation.path.slice(1).split("/").map(part => part.replaceAll("~1", "/").replaceAll("~0", "~"));
        if (parts.some(part => ["__proto__", "prototype", "constructor"].includes(part))) {
            throw new Error("vibe_native_patch_invalid");
        }
        let parent = { root: result };
        let key = "root";
        if (parts.length) {
            parent = result;
            for (const part of parts.slice(0, -1)) {
                if (!object(parent) && !Array.isArray(parent) || !Object.hasOwn(parent, part)) {
                    throw new Error("vibe_native_patch_missing");
                }
                parent = parent[part];
            }
            key = parts.at(-1);
        }
        if (!object(parent) && !Array.isArray(parent)) {
            throw new Error("vibe_native_patch_parent_invalid");
        }
        const current = parent[key];
        if (operation.op === "test") {
            if (JSON.stringify(current) !== JSON.stringify(operation.value)) {
                throw new Error("vibe_native_patch_test_failed");
            }
        }
        else if (operation.op === "append") {
            if (typeof current === "string" && typeof operation.value === "string") {
                parent[key] = current + operation.value;
            }
            else if (Array.isArray(current) && Array.isArray(operation.value)) {
                parent[key] = [...current, ...copy(operation.value)];
            }
            else {
                throw new Error("vibe_native_append_invalid");
            }
        }
        else if (Array.isArray(parent)) {
            const index = key === "-" ? parent.length : Number(key);
            if (!Number.isSafeInteger(index) || index < 0 || index > parent.length ||
                operation.op !== "add" && index === parent.length)
            {
                throw new Error("vibe_native_array_patch_invalid");
            }
            parent.splice(index, operation.op === "add" ? 0 : 1, ...(operation.op === "remove" ? [] : [copy(operation.value)]));
        }
        else if (operation.op === "remove") {
            delete parent[key];
        }
        else {
            if (operation.op === "replace" && !Object.hasOwn(parent, key)) {
                throw new Error("vibe_native_replace_missing");
            }
            parent[key] = copy(operation.value);
        }
        if (!parts.length) {
            result = parent.root;
        }
    }
    return result;
}

function block(entry, suffix, role, kind, text = "", state = undefined)
{
    return { id: `${entry.id}:${suffix}`, message_id: entry.id, turn_id: entry.turnId || "", role, phase: "unknown", kind,
        state: state || (entry.generationStatus === "in_progress" ? "in_progress" : "completed"), label: "", text,
        tool_call_id: "", data: {} };
}

function binary(value)
{
    if (typeof value !== "string" || value.length > 12 * 1024 * 1024 || value.length % 4 !== 0 ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value))
    {
        throw new Error("vibe_native_binary_invalid");
    }
    return Buffer.from(value, "base64");
}

class Vibe_view
{
    constructor(native, id, generation, emit, signal)
    {
        this.native = native;
        this.id = id;
        this.generation = generation;
        this.projection = new Native_chat_projection(emit);
        this.state = undefined;
        this.entries = new Map();
        this.entry_sizes = new Map();
        this.retained_size = 0;
        this.session_size = 0;
        this.callbacks = new Map();
        this.buffer = [];
        this.buffer_bytes = 0;
        this.loading = true;
        this.closed = false;
        this.watermark = 0;
        signal.addEventListener("abort", () => this.close(), { once: true });
    }

    current()
    {
        return !this.closed && this.native.current?.id === this.id && this.native.generation === this.generation;
    }

    close()
    {
        this.closed = true;
        this.projection.close();
        this.entries.clear();
        this.entry_sizes.clear();
        this.retained_size = 0;
        this.state = undefined;
        this.callbacks.clear();
        this.buffer = [];
        this.buffer_bytes = 0;
        this.native.views.delete(this);
    }

    fail(reason)
    {
        this.projection.fail(reason);
        this.close();
    }

    snapshot(state, watermark)
    {
        if (state?.session?.id !== this.id || !Array.isArray(state.history) || state.history.length > retained_entries ||
            !Number.isSafeInteger(watermark) || bytes(state) > retained_bytes ||
            !Array.isArray(state.activeCallbacks ?? []) || (state.activeCallbacks?.length ?? 0) > 128)
        {
            throw new Error("vibe_native_snapshot_invalid");
        }
        // Keep each retained native entry once. Pending callbacks reference the
        // same object, including active callbacks outside the history window.
        this.state = { session: copy(state.session) };
        this.session_size = bytes(this.state.session);
        this.retained_size = this.session_size;
        this.watermark = watermark;
        this.entries.clear();
        this.entry_sizes.clear();
        this.callbacks.clear();
        for (const entry of state.history) {
            this.retain(entry);
        }
        // Snapshot answer authority is the native activeCallbacks list, even
        // when a historical entry still carries an earlier open state.
        this.callbacks.clear();
        for (const entry of state.activeCallbacks ?? []) {
            this.retain(entry);
        }
    }

    retain(entry)
    {
        if (!object(entry) || typeof entry.id !== "string" || !entry.id || Buffer.byteLength(entry.id) > 256) {
            throw new Error("vibe_native_entry_invalid");
        }
        const entry_size = bytes(entry);
        const next_size = this.retained_size - (this.entry_sizes.get(entry.id) ?? 0) + entry_size;
        if ((!this.entries.has(entry.id) && this.entries.size >= retained_entries) || next_size > retained_bytes) {
            throw new Error("vibe_native_retained_capacity");
        }
        const retained = copy(entry);
        this.retained_size = next_size;
        this.entry_sizes.set(entry.id, entry_size);
        this.entries.set(entry.id, retained);
        this.callback(retained);
    }

    async acquire()
    {
        try {
            const result = await this.native.call("session/read", { sessionId: this.id,
                history: { limit: 200, direction: "backward" }, turns: { limit: 1, direction: "backward" } });
            if (!this.current()) {
                this.fail("vibe_native_conversation_replaced");
                return;
            }
            this.snapshot(result.state, result.lastEventId);
            for (const frame of this.buffer) {
                this.apply(frame);
            }
            this.buffer = [];
            this.buffer_bytes = 0;
            this.loading = false;
            this.publish();
        }
        catch {
            this.fail("vibe_native_snapshot_unavailable");
        }
    }

    event(frame)
    {
        if (!this.current()) {
            this.fail("vibe_native_conversation_replaced");
            return;
        }
        const params = frame.params;
        if (!object(params)) {
            return;
        }
        if (params.sessionId !== this.id && params.callback?.sessionId !== this.id) {
            return;
        }
        try {
            if (this.loading) {
                this.buffer_bytes += bytes(frame);
                if (this.buffer.length >= 16384 || this.buffer_bytes > 8 * 1024 * 1024) {
                    throw new Error("vibe_native_capture_capacity");
                }
                this.buffer.push(copy(frame));
            }
            else {
                this.apply(frame);
                this.publish();
            }
        }
        catch (error) {
            this.fail(error?.message === "vibe_native_retained_capacity" ? error.message : "vibe_native_projection_unavailable");
        }
    }

    apply(frame)
    {
        const params = frame.params;
        if (Number.isSafeInteger(params.eventId)) {
            if (params.eventId <= this.watermark) {
                return;
            }
            this.watermark = params.eventId;
        }
        if (frame.method === "session/snapshot") {
            this.projection.reset();
            this.snapshot(params.state, params.eventId);
        }
        else if (frame.method === "history/entryAdded") {
            this.retain(params.entry);
        }
        else if (frame.method === "history/entryUpdated") {
            const prior = this.entries.get(params.entryId);
            if (!prior) {
                throw new Error("vibe_native_history_patch_outside_window");
            }
            const next = patched(prior, params.patch);
            this.retain(next);
        }
        else if (frame.method === "session/updated") {
            const session = patched(this.state.session, params.patch);
            const session_size = bytes(session);
            if (this.retained_size - this.session_size + session_size > retained_bytes) {
                throw new Error("vibe_native_retained_capacity");
            }
            this.retained_size += session_size - this.session_size;
            this.session_size = session_size;
            this.state.session = session;
        }
        else if (frame.method === "callback/call") {
            this.retain(params.callback);
        }
        else if (["session/stopped", "session/closed"].includes(frame.method)) {
            this.fail("vibe_native_conversation_closed");
        }
    }

    callback(entry)
    {
        if (entry.type !== "callback") {
            return;
        }
        if (entry.state.status === "open") {
            this.callbacks.set(entry.callbackId, entry);
        }
        else {
            this.callbacks.delete(entry.callbackId);
        }
    }

    publish()
    {
        if (this.closed || this.loading) {
            return;
        }
        const rows = [];
        const requests = [];
        for (const entry of this.entries.values()) {
            if (entry.type === "message") {
                for (const [index, item] of entry.content.entries()) {
                    if (item.type === "text") {
                        rows.push(block(entry, `content:${index}`, entry.role, "markdown", item.text));
                        continue;
                    }
                    let value;
                    let mime;
                    if (item.type === "image" && item.attachment?.source?.kind === "inline") {
                        value = binary(item.attachment.source.data);
                        mime = item.attachment.mimeType;
                    }
                    else if (item.type === "resource" && ["text", "blob"].includes(item.resource?.kind)) {
                        value = item.resource.kind === "text" ? Buffer.from(item.resource.text) : binary(item.resource.blob);
                        mime = item.resource.mediaType || "application/octet-stream";
                    }
                    if (value) {
                        const kind = mime.startsWith("image/") ? "image" : mime.startsWith("audio/") ? "audio" : mime.startsWith("video/") ? "video" : "file";
                        const row = block(entry, `content:${index}`, entry.role, kind);
                        row.resource = this.projection.resource(value, mime);
                        rows.push(row);
                    }
                    else {
                        // A native path/URI is display metadata, not permission
                        // to read arbitrary files or fetch remote resources.
                        rows.push(this.projection.data(block(entry, `content:${index}`, entry.role, "file"), { native: item, unavailable: "native_media_bytes_absent" }));
                    }
                }
            }
            else if (entry.type === "reasoning") {
                rows.push(this.projection.data(block(entry, "reasoning", "assistant", "reasoning", entry.text), { summary: entry.summary ?? [] }));
            }
            else if (entry.type === "effect") {
                const status = entry.state.status;
                const state = status === "skipped" ? "cancelled" :
                    ["completed", "failed", "cancelled"].includes(status) ? status : "in_progress";
                const call = block(entry, "call", "assistant", "tool_call", "", state);
                call.label = entry.title;
                call.tool_call_id = entry.toolCallId || entry.id;
                rows.push(this.projection.data(call, entry.detail));
                const result = block(entry, "result", "tool", "tool_result", entry.state.outputText || entry.state.error?.message || entry.state.reason || "", state);
                result.label = entry.title;
                result.tool_call_id = call.tool_call_id;
                rows.push(this.projection.data(result, entry.state));
            }
        }
        for (const [id, entry] of this.callbacks) {
            const detail = entry.detail;
            const request = { id, kind: "approval", message_id: entry.id, record_id: "", title: entry.title,
                prompt: detail.reason || "", data: {}, response_available: true };
            if (detail.kind === "approval") {
                const decisions = detail.choices.filter(value => ["approve", "deny", "cancel_turn"].includes(value));
                this.projection.data(request, { decisions: decisions.map(value => ({ id: value, label: value.replaceAll("_", " "), value })), detail });
                if (!decisions.length) {
                    request.response_available = false;
                    request.response_reason = "vibe_native_approval_choices_unavailable";
                }
            }
            else if (detail.kind === "user_input") {
                const questions = detail.request.questions;
                const only_choices = questions.every(question => question.hideOther);
                request.kind = only_choices ? "choice" : "form";
                if (only_choices) {
                    this.projection.data(request, { questions: questions.map((question, index) => ({
                        id: `q${index}`, label: question.header || question.question, prompt: question.context || question.question,
                        multiple: question.multiSelect, options: question.options.map(option => ({ label: option.label, value: option.label, description: option.description })),
                    })) });
                }
                else {
                    this.projection.data(request, { schema: { type: "object", additionalProperties: false,
                        required: questions.map((_, index) => `q${index}`),
                        properties: Object.fromEntries(questions.map((question, index) => {
                            const values = question.options.map(option => option.label);
                            const choice = { type: "string", ...(question.hideOther ? { enum: values } : { examples: values }) };
                            return [`q${index}`, { title: question.question, description: question.context || "",
                                ...(question.multiSelect ? { type: "array", items: choice, minItems: 1, uniqueItems: true } : choice) }];
                        })),
                    } });
                }
            }
            else {
                continue;
            }
            requests.push(request);
        }
        const input_available = !this.state.session.readOnlyReason && !["archived", "failed"].includes(this.state.session.status.type);
        this.projection.publish(rows, requests, { features, input_available,
            ...(!input_available ? { input_reason: "vibe_native_session_read_only" } : {}),
            history_complete: true, history_coverage: "retained_window" });
        if (this.projection.closed) {
            this.close();
        }
    }

    async submit(payload, context)
    {
        if (!this.current() || this.loading || !this.projection.state.input_available) {
            return unavailable("vibe_native_input_unavailable");
        }
        const content = [];
        let total = 0;
        for (const input of payload.inputs) {
            if (input.kind === "text") {
                content.push({ type: "text", text: input.text });
                continue;
            }
            if (!["image", "file"].includes(input.kind) || !isAbsolute(input.path)) {
                return rejected("vibe_native_input_unsupported");
            }
            const file = await open(input.path, "r");
            let value;
            try {
                const info = await file.stat();
                if (!info.isFile() || info.size + total > 8 * 1024 * 1024) {
                    return rejected("vibe_native_attachment_capacity");
                }
                value = Buffer.alloc(info.size);
                let offset = 0;
                while (offset < value.length) {
                    const read = await file.read(value, offset, value.length - offset, offset);
                    if (!read.bytesRead) {
                        return rejected("vibe_native_attachment_changed");
                    }
                    offset += read.bytesRead;
                }
                if ((await file.stat()).size !== info.size) {
                    return rejected("vibe_native_attachment_changed");
                }
                total += value.length;
            }
            finally {
                await file.close();
            }
            if (input.kind === "image") {
                content.push({ type: "image", uri: `data:${input.mime_type};base64,${value.toString("base64")}`, mediaType: input.mime_type, altText: basename(input.path) });
            }
            else {
                content.push({ type: "embedded_resource", uri: pathToFileURL(input.path).href,
                    mediaType: input.mime_type, blob: value.toString("base64") });
            }
        }
        if (!this.current() || context.signal.aborted) {
            return unavailable("vibe_native_view_closed");
        }
        context.dispatched();
        const result = await this.native.call("session/turn/enqueue", { sessionId: this.id, idempotencyKey: payload.operation_id,
            entries: [{ role: "user", entryId: payload.operation_id, content }] });
        return typeof result?.queueItemId === "string" ? accepted(result.queueItemId) :
            { disposition: "uncertain", reason: "vibe_native_admission_receipt_missing" };
    }

    async respond(payload, context)
    {
        const current = this.projection.requests.get(payload.request_id);
        const entry = this.callbacks.get(payload.request_id);
        if (!this.current() || !entry || !current || current.revision !== payload.revision || !current.response_available) {
            return rejected("vibe_native_request_stale");
        }
        const cancel = payload.kind === "cancel";
        const detail = entry.detail;
        let output;
        if (detail.kind === "approval") {
            const choice = cancel ? (detail.choices.includes("deny") ? "deny" : "cancel_turn") : payload.response.decision;
            if (!["approve", "deny", "cancel_turn"].includes(choice) || !detail.choices.includes(choice)) {
                return rejected("vibe_native_decision_invalid");
            }
            output = { type: "approval", decision: { type: choice } };
        }
        else {
            const values = current.kind === "choice" ? payload.response.answers : payload.response;
            const answers = [];
            if (!cancel) {
                for (const [index, question] of detail.request.questions.entries()) {
                    const selected = values?.[`q${index}`];
                    const parts = question.multiSelect ? selected : [selected];
                    if (!Array.isArray(parts) || !parts.length || parts.some(value => typeof value !== "string") ||
                        !question.multiSelect && Array.isArray(selected))
                    {
                        return rejected("vibe_native_answer_invalid");
                    }
                    const other = parts.some(value => !question.options.some(option => option.label === value));
                    if (other && question.hideOther) {
                        return rejected("vibe_native_answer_invalid");
                    }
                    answers.push({ question: question.question, answer: parts.join(", "), isOther: other });
                }
            }
            output = { type: "user_input", result: { answers, cancelled: cancel } };
        }
        const claim = this.native.claim_callback(this.id, entry);
        if (claim?.unavailable) {
            return unavailable(claim.unavailable);
        }
        if (!claim) {
            return rejected("vibe_native_request_already_dispatched");
        }
        claim.expected = output;
        try {
            context.dispatched();
        }
        catch (error) {
            claim.owner = undefined;
            delete claim.expected;
            throw error;
        }
        const result = await this.native.call("callback/result", {
            sessionId: this.id, result: { callbackId: payload.request_id, output },
        }, claim);
        if (result?.accepted !== true) {
            return { disposition: "uncertain", reason: "vibe_native_callback_receipt_missing" };
        }
        // Vibe's approval gate acknowledges repeated answers while retaining
        // the first answer. The native boolean alone is not winner evidence.
        // This owned transport observes every terminal response; a competing
        // response or unexplained withdrawal before our receipt is uncertain.
        // An answered event is evidence only when its typed native output
        // matches this exact response, not merely because the prompt vanished.
        if (claim.contested || claim.withdrawn && !claim.settlement_matches) {
            return { disposition: "uncertain", reason: "vibe_native_callback_settlement_uncertain" };
        }
        if (this.current() && this.callbacks.get(payload.request_id) === entry) {
            this.callbacks.delete(payload.request_id);
            this.publish();
        }
        return accepted(payload.request_id);
    }
}

/** One proxy for the app server the original Rust TUI was already configured
 * to start. It never initializes, opens, resumes or switches a native session. */
export async function start_vibe_chat({ input, output, child, registration_file, native_request_timeout_ms = 55000 })
{
    if (!Number.isSafeInteger(native_request_timeout_ms) || native_request_timeout_ms < 1 || native_request_timeout_ms > 55000) {
        throw new Error("vibe_native_timeout_invalid");
    }
    const namespace = randomBytes(16).toString("hex");
    let sequence = 0;
    let closed = false;
    const client_requests = new Map();
    const own_requests = new Map();
    const callback_claims = new Map();
    let callback_capacity = false;
    const native = { current: undefined, generation: 0, views: new Set(), call, claim_callback };

    function callback_claim(session_id, callback_id, entry_id)
    {
        if ([session_id, callback_id].some(value => typeof value !== "string" || !value || Buffer.byteLength(value) > 256) ||
            entry_id !== undefined && (typeof entry_id !== "string" || !entry_id || Buffer.byteLength(entry_id) > 256))
        {
            return undefined;
        }
        const key = JSON.stringify([session_id, callback_id]);
        let claim = callback_claims.get(key);
        if (claim && entry_id && claim.entry_id && claim.entry_id !== entry_id) {
            // A new native entry is new request authority. An old in-flight
            // receipt cannot prove which incarnation an idempotent ID settled.
            claim.contested = true;
            claim = undefined;
        }
        if (!claim) {
            if (!callback_claims.has(key) && callback_claims.size >= 1024) {
                callback_capacity = true;
                return undefined;
            }
            claim = { session_id, entry_id, owner: undefined, contested: false, settled: false,
                closed: false, withdrawn: false, settlement_matches: false };
            callback_claims.set(key, claim);
        }
        else if (entry_id && !claim.entry_id) {
            claim.entry_id = entry_id;
        }
        return claim;
    }

    function observe_callback(entry, session_id)
    {
        if (entry?.type === "callback") {
            const claim = callback_claim(entry.sessionId || session_id, entry.callbackId, entry.id);
            if (claim) {
                callback_state(claim, entry.state);
            }
        }
    }

    function callback_state(claim, state)
    {
        if (state?.status !== "open") {
            claim.closed = true;
        }
        if (claim.owner !== "rich" || claim.settled) {
            return;
        }
        // Retain only bounded in-flight settlement evidence, never every past
        // callback's output. Native answer values can precede their RPC receipt.
        if (!object(state) || bytes(state) > 128 * 1024) {
            claim.withdrawn = true;
            claim.settlement_matches = false;
            delete claim.state;
            return;
        }
        claim.state = copy(state);
        if (state.status !== "open") {
            claim.withdrawn = true;
            claim.settlement_matches = state.status === "answered" &&
                !!claim.expected && same_callback_output(state.output, claim.expected);
        }
    }

    function claim_callback(session_id, entry)
    {
        if (callback_capacity) {
            return { unavailable: "vibe_native_callback_capacity" };
        }
        const claim = callback_claim(session_id, entry.callbackId);
        if (!claim || claim.owner || claim.closed || claim.entry_id && claim.entry_id !== entry.id) {
            return undefined;
        }
        claim.entry_id = entry.id;
        claim.owner = "rich";
        return claim;
    }

    function terminal_callback(session_id, callback_id)
    {
        const claim = callback_claim(session_id, callback_id);
        if (claim?.owner === "rich" && !claim.settled) {
            claim.contested = true;
        }
        else if (claim && !claim.owner) {
            claim.owner = "terminal";
        }
    }

    function finish_claim(claim)
    {
        if (claim) {
            claim.settled = true;
            delete claim.expected;
            delete claim.state;
        }
    }

    function write(stream, value)
    {
        const line = `${JSON.stringify(value)}\n`;
        if (closed || stream.destroyed || Buffer.byteLength(line) > maximum || stream.writableLength + Buffer.byteLength(line) > maximum) {
            throw new Error("vibe_native_transport_capacity");
        }
        stream.write(line);
    }

    function replace(state)
    {
        const session = state?.session;
        if (!session?.id) {
            return;
        }
        if (native.current?.id !== session.id) {
            ++native.generation;
            callback_claims.clear();
            callback_capacity = false;
            for (const view of [...native.views]) {
                view.fail("vibe_native_conversation_replaced");
            }
        }
        native.current = { id: session.id, title: session.title || "Mistral Vibe" };
        for (const entry of state.activeCallbacks ?? []) {
            observe_callback(entry, session.id);
        }
    }

    function call(method, params, claim)
    {
        if (closed || own_requests.size >= 32) {
            if (claim) {
                // Capacity refusal has sent no native answer. Release the
                // provisional claim as well as its bounded expected output.
                claim.owner = undefined;
                delete claim.expected;
                delete claim.state;
            }
            const error = new Error("vibe_native_request_capacity");
            error.not_dispatched = true;
            return Promise.reject(error);
        }
        const id = `logonomic:${namespace}:${++sequence}`;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                // The native call can still be running. Keep its correlation
                // and occupied slot until its real reply or transport EOF.
                const held = own_requests.get(id);
                if (held) { held.timed_out = true; }
                finish_claim(claim);
                reject(new Error("vibe_native_timeout"));
            }, native_request_timeout_ms);
            timer.unref();
            own_requests.set(id, { resolve, reject, timer, claim, timed_out: false });
            try {
                write(child.stdin, { jsonrpc: "2.0", id, method, params });
            }
            catch (error) {
                own_requests.delete(id);
                clearTimeout(timer);
                finish_claim(claim);
                reject(error);
            }
        });
    }

    function from_client(frame)
    {
        if (frame.method === "callback/result") {
            terminal_callback(frame.params?.sessionId, frame.params?.result?.callbackId);
        }
        if (frame.method && Object.hasOwn(frame, "id")) {
            if (client_requests.size >= 256) {
                throw new Error("vibe_native_client_capacity");
            }
            const id = `terminal:${namespace}:${++sequence}`;
            client_requests.set(id, { original: frame.id, method: frame.method });
            write(child.stdin, { ...frame, id });
        }
        else if (!frame.method && Object.hasOwn(frame, "id")) {
            // Native server requests retain their integer IDs. This response
            // acknowledges callback delivery; only callback/result is a human
            // semantic answer and may acquire or contest a response claim.
            write(child.stdin, frame);
        }
        else {
            write(child.stdin, frame);
        }
    }

    function from_server(frame)
    {
        if (!frame.method && Object.hasOwn(frame, "id")) {
            const own = own_requests.get(frame.id);
            if (own) {
                own_requests.delete(frame.id);
                clearTimeout(own.timer);
                finish_claim(own.claim);
                if (own.timed_out) {
                    return;
                }
                if (frame.error) {
                    const error = new Error("vibe_native_rpc_rejected");
                    error.native = frame.error;
                    own.reject(error);
                }
                else {
                    own.resolve(frame.result);
                }
                return;
            }
            const held = client_requests.get(frame.id);
            if (!held) {
                throw new Error("vibe_native_response_identity_invalid");
            }
            client_requests.delete(frame.id);
            if (!frame.error && ["session/start", "session/resume", "session/continue", "session/fork", "session/history/clear", "session/compact"].includes(held.method)) {
                replace(frame.result?.state);
            }
            if (!frame.error && held.method === "session/stop") {
                ++native.generation;
                native.current = undefined;
                callback_claims.clear();
                callback_capacity = false;
                for (const view of [...native.views]) {
                    view.fail("vibe_native_conversation_closed");
                }
            }
            write(output, { ...frame, id: held.original });
            return;
        }
        if (frame.params?.state?.session && ["session/snapshot", "session/contextCleared", "session/compacted"].includes(frame.method)) {
            replace(frame.params.state);
        }
        if (frame.method === "history/entryAdded") {
            observe_callback(frame.params?.entry, frame.params?.sessionId);
        }
        if (frame.method === "history/entryUpdated" && Array.isArray(frame.params?.patch)) {
            const state_patch = frame.params.patch.filter(change => typeof change.path === "string" &&
                (change.path === "/state" || change.path.startsWith("/state/")));
            if (state_patch.length) {
                for (const claim of callback_claims.values()) {
                    if (claim.session_id === frame.params.sessionId && claim.entry_id === frame.params.entryId)
                    {
                        try {
                            callback_state(claim, patched({ state: claim.state || { status: "open" } }, state_patch).state);
                        }
                        catch {
                            claim.contested = true;
                        }
                    }
                }
            }
        }
        if (frame.method === "callback/call") {
            observe_callback(frame.params?.callback, frame.params?.sessionId);
        }
        for (const view of [...native.views]) {
            view.event(frame);
        }
        // Rust's Incoming.id is Option<u64>. Preserve native server request
        // IDs and delivery correlation exactly; no reverse remapping is needed.
        write(output, frame);
    }

    function read(stream, receive)
    {
        let buffer = Buffer.alloc(0);
        stream.on("data", chunk => {
            try {
                if (buffer.length + chunk.length > maximum) {
                    throw new Error("vibe_native_frame_capacity");
                }
                buffer = Buffer.concat([buffer, chunk]);
                for (;;) {
                    const end = buffer.indexOf(10);
                    if (end < 0) {
                        break;
                    }
                    const frame = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, end)));
                    buffer = buffer.subarray(end + 1);
                    if (!object(frame) || frame.jsonrpc !== "2.0") {
                        throw new Error("vibe_native_frame_invalid");
                    }
                    receive(frame);
                }
            }
            catch {
                void close();
            }
        });
        stream.on("error", () => { void close(); });
        stream.on("end", () => { void close(); });
    }

    const endpoint = await start_native_chat_endpoint({
        registration_file,
        list(payload) {
            return payload.cursor ? { available: false, reason: "vibe_native_cursor_invalid" } :
                { available: true, candidates: native.current ? [native.current] : [], cursor: "", more: false };
        },
        async open(payload, authority, emit, signal) {
            if (!native.current || payload.conversation_id !== native.current.id || signal.aborted) {
                return { result: { available: false, reason: "vibe_native_conversation_unavailable" } };
            }
            const view = new Vibe_view(native, native.current.id, native.generation, emit, signal);
            native.views.add(view);
            await view.acquire();
            if (view.closed) {
                return { result: { available: false, reason: "vibe_native_snapshot_unavailable" } };
            }
            return {
                result: { available: true, stream_id: payload.stream_id, conversation_id: view.id,
                    title: native.current.title, features, input_available: view.projection.state.input_available,
                    ...(!view.projection.state.input_available ? { input_reason: "vibe_native_session_read_only" } : {}) },
                close: () => view.close(),
                submit: async (request, context) => mutate("session/turn/enqueue", () => view.submit(request, context)),
                respond: async (request, context) => mutate("callback/result", () => view.respond(request, context)),
                read_resource: request => view.projection.read_resource(request),
            };
        },
    });

    async function mutate(method, operation)
    {
        try {
            return await operation();
        }
        catch (error) {
            if (error.not_dispatched) {
                return unavailable("vibe_native_request_capacity");
            }
            const native_error = error.native;
            // Correlation alone proves no refusal: enqueue can admit work and
            // then fail during persistence. Only documented pre-admission
            // dispatch/identity refusals are definite; all other errors remain
            // uncertain through the shared dispatched-operation ledger.
            if (object(native_error) && (
                ["not_initialized", "method_not_found"].includes(native_error.code) ||
                method === "callback/result" && native_error.code === "callback_closed" ||
                method === "session/turn/enqueue" && (
                    native_error.code === "conflict" && native_error.data?.harnessCode === "turn_conflict" ||
                    native_error.code === "not_found" && native_error.data?.harnessCode === "session_not_found")))
            {
                return rejected("vibe_native_operation_rejected");
            }
            throw error;
        }
    }

    async function close()
    {
        if (closed) {
            return;
        }
        closed = true;
        for (const view of [...native.views]) {
            view.fail("vibe_native_transport_closed");
        }
        for (const held of own_requests.values()) {
            clearTimeout(held.timer);
            finish_claim(held.claim);
            held.reject(new Error("vibe_native_transport_closed"));
        }
        own_requests.clear();
        await endpoint.close();
        child.stdin.end();
        // This is the original TUI's owned server transport, not a chat view.
        // Its EOF follows the native process lifetime. A view close never enters here.
    }
    read(input, from_client);
    read(child.stdout, from_server);
    child.on("exit", () => { void close(); });
    child.on("error", () => { void close(); });
    output.on("error", () => { void close(); });
    return { close };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const directory = process.env.VNM_VIBE_CHAT_DIRECTORY;
    const argv = JSON.parse(process.env.VNM_VIBE_CHAT_NATIVE_ARGV || "null");
    if (!isAbsolute(directory || "") || !Array.isArray(argv) || !argv.length || argv.some(value => typeof value !== "string")) {
        throw new Error("vibe_native_chat_launch_invalid");
    }
    const environment = { ...process.env, VIBE_APP_SERVER_CMD: process.env.VNM_VIBE_CHAT_ORIGINAL_COMMAND };
    delete environment.VNM_VIBE_CHAT_DIRECTORY;
    delete environment.VNM_VIBE_CHAT_NATIVE_ARGV;
    delete environment.VNM_VIBE_CHAT_ORIGINAL_COMMAND;
    const child = spawn(argv[0], argv.slice(1), { env: environment, stdio: ["pipe", "pipe", "inherit"] });
    const endpoint = await start_vibe_chat({ input: process.stdin, output: process.stdout, child,
        registration_file: join(directory, "native-chat.json") });
    child.once("exit", code => { void endpoint.close().finally(() => process.exit(code ?? 1)); });
    process.once("SIGTERM", () => { void endpoint.close(); child.kill("SIGTERM"); });
    process.once("SIGINT", () => { void endpoint.close(); child.kill("SIGINT"); });
}
