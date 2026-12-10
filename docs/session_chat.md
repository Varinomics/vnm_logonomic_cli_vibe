# Live rich chat through the original Vibe app server

`session-chat@2` observes and operates on the original Rust TUI's privately
owned app-server connection. A managed transport helper preserves native
JSON-RPC messages, request correlation, initialization, account and startup
parameters. It observes native history events and adds typed requests on that
same connection. It never initializes another server connection, opens a second
session, resumes stored history or replaces the terminal UI.

## Supported explicit launch

The supported version is **Mistral Vibe 3.2.2 or newer**, with Node.js 18 or newer
available in the launch environment. Select the stock installed **`vibe-rs`**
binary as a Direct launcher and explicitly select its private stdio app server
with the native `VIBE_APP_SERVER_CMD` environment variable. The command must name
the installed `vibe-app-server` executable, optionally with `--cli-plugins`.
Replay, multiplex/shared-server commands and unknown app-server arguments are
unavailable for chat. Existing ordinary Vibe launches retain their behavior.

For a Python wheel installation, an example native launcher is:

```text
/absolute/venv/lib/python3.12/site-packages/vibe/_bin/vibe-rs
```

Its saved launcher environment selects the original server and profile:

```text
VIBE_APP_SERVER_CMD='/absolute/venv/bin/vibe-app-server' --cli-plugins
VIBE_HOME=/absolute/path/to/your/existing/vibe-profile
```

Use the paths from the actual installation; Python version and platform paths
can differ. Keep existing native account, model, configuration and permission
choices. The add-on wraps that already selected stdio transport. It does not
enable or disable an experimental setting or grant additional tool permissions.
The native TUI remains responsible for trust and its own startup policy.

The wheel's ordinary Python `vibe` launcher does not preserve an externally
supplied `VIBE_APP_SERVER_CMD`: its `_app_server_env` chooses the bundled server
path. It can also select the experimental shared server. Silently rewriting
that launcher would change its launch semantics. Therefore it remains available
as an ordinary terminal launch, with a precise chat-unavailable result. The
native Rust launch above is the supported opt-in route. A future ordinary-wheel
route needs an upstream launcher option preserving an owned transport wrapper.

Start the supported launch in Logonomic, open the shared chat view, and select
the live **Mistral Vibe** conversation. The rich composer and original terminal
operate on the same native session. Hiding or closing chat leaves that TUI and
app server running. Native `/clear`, compact handoff, session replacement or
closure retires the old selected subscription; choose the new live candidate
explicitly. Saved sessions are never listed as live candidates or cold-resumed
to satisfy a selection.

## Native mapping

| Shared surface | Native authority |
| --- | --- |
| Discovery/open | The session actually attached by the original TUI's `session/start`, `resume` or `continue` response. Opening a view takes one `session/read` snapshot with 200 history entries and captures its watermark before replaying buffered native events. Coverage is `retained_window`. |
| Streaming | `history/entryAdded` and `history/entryUpdated`, including native string/list `append` patches. Entry IDs, content indices, native turn IDs, generation completion and effect state determine stable records. Pending/running/blocked effects remain in progress; native skipped effects become cancelled with their native reason and structured state preserved. `session/snapshot` resets old resource/request authority. |
| Human input | `session/turn/enqueue` with a typed user entry, the operation ID as native idempotency key and ordered content. `queueItemId` proves admission, not model completion. Native queue policy owns when it starts. |
| Approval | `callback/result` with native `ApprovalCallbackOutput`. Only choices actually present in the callback are offered; this integration offers `approve`, `deny` and `cancel_turn` without creating remembered permission grants. |
| Questions | `callback/result` with `UserInputCallbackOutput`. Native question identity and original text stay private. Fixed choices use typed choices; native freeform/multiselect questions use a typed form. The native output remains `{answers, cancelled}`, including `isOther`, rather than a new prompt. |
| Attachments | Host-selected files are read once with an aggregate 8 MiB bound. Images become native inline image content; files become native embedded resource content. The native app server prepares model-visible content. There is no separate audio-input contract. |
| Media/structured output | Native inline images and embedded text/binary resources use opaque immutable resource references. Complete effect details/results remain structured JSON, resource-backed when large. A native file path or remote URI alone does not authorize an output read. |
| Apps and other forms | The 3.2.2 app-server callback vocabulary is approval/user-input, and its protocol has no MCP App action interface. Widgets, URL requests and arbitrary native JSON-schema forms are unavailable. The shared renderer's ability to display them does not create native authority. |

The native TUI and rich view can race to answer the same callback. Terminal
settlement removes the rich pending request. A request revision or resource
version from a previous view/reset cannot authorize a later action. Only known
native refusals that precede admission are rejected. The native app server can
enqueue work before persistence raises `internal_error`; that response and
other unclassified failures after dispatch remain uncertain. An accepted
callback/enqueue result remains accepted if the view closes during the request.
The shared operation ledger prevents replay under the same ID from dispatching
again.

The original TUI automatically acknowledges `callback/call` delivery with
`{callbackId, accepted:true}` before showing the prompt. This acknowledgement
does not claim an answer. Only its later `callback/result` is a semantic human
response. Server-initiated requests retain their original integer IDs because
the stock Rust receiver accepts `u64` IDs; the delivery response returns with
the same ID. Added rich requests have separate string correlation IDs on the
server side and never appear as server requests in the original TUI.

The native `callback/result` response contains `accepted:true`, but Vibe's
`ApprovalPrompts.answer` explicitly accepts and ignores repeated answers. That
boolean does not identify the winning responder on its own. The original owned
transport therefore retains a bounded response claim for each native callback
incarnation across all rich views. A previously forwarded terminal/rich answer
prevents another rich dispatch. A terminal answer forwarded before the rich
operation's correlated native receipt makes its result `uncertain`, even if the
native response says accepted. Native withdrawal can precede that receipt: only
an `AnsweredCallbackState` containing this exact typed output explains that
withdrawal. Missing, different, cancelled or expired state remains uncertain.
A settled native receipt is accepted only with uncontested ownership and any
earlier withdrawal explained by native output. The receipt label is the native
callback ID, not an invented unique native mutation token. No conclusion is
inferred from disappearance of the prompt or completion of a tool write.

## Transport and package boundaries

Vendor code resides in `assets/vibe-chat.mjs`; the package installs the shared
SDK `session_chat_native_endpoint.mjs` through `SESSION_CHAT_ASSET`. The C++
adapter uses `Session_chat_native_bridge` and a host-owned scratch registration
directory. The browser never supplies a server command, session/account override,
resource path or attachment path. The proxy restores the original native server
environment for server descendants and does not inherit rich-chat registration
into a nested model runtime.

Native frames and queued writes are limited to 16 MiB. There are at most 32
outstanding added native requests and 256 original-terminal request correlations.
A rich native request that exceeds its 55-second deadline returns uncertain
while its ID and occupied slot remain retained until the actual native reply
or transport closure. A late reply is consumed safely and releases the slot;
it does not close the original TUI or automatically repeat the operation. Its
already uncertain public receipt stays uncertain. Refusing a new rich request
because all slots are occupied sends no native operation and releases any
provisional callback response claim.
The owned transport retains at most 1,024 callback response identities per
native conversation generation; exhausting that budget makes further rich
responses unavailable while preserving terminal transport.
Per view, initial acquisition and retained native session/entry data are bounded
by 8 MiB / 16,384 entries, with at most 128 projected pending requests. Every live
entry addition and patch counts, including notices, checkpoints, agent results
and ended callbacks that do not produce public rows. Pending callbacks reference
the same retained entry rather than a second copy. Exceeding this retained
budget retires the rich view and preserves original terminal transport.
Resource identities/bytes and operation
replay use the shared SDK's 256 / 64 MiB and 1,024-operation bounds. An invalid
patch, missing retained entry, transport loss or exceeded bound retires the view
explicitly. There is no periodic history acquisition or fallback transcript
reader.

The proxy preserves the original app-server lifetime: closing a chat view only
detaches its observer. Native TUI EOF closes its owned transport and app server
as usual. It never connects to another client's shared-server holder or asks for
takeover authority.

## Source and validation

The protocol/source oracle is
[`mistralai/mistral-vibe` at `56f94359c8eceeb1480aed507d18c181400fbfb8`](https://github.com/mistralai/mistral-vibe/tree/56f94359c8eceeb1480aed507d18c181400fbfb8),
matching official installed `mistral-vibe` 3.2.2 and its required
`mistralai-vibe-harness` 0.1.37. The relevant primary sources are
[app-server protocol/lifecycle](https://github.com/mistralai/mistral-vibe/blob/56f94359c8eceeb1480aed507d18c181400fbfb8/docs/reference/app-server-protocol.md),
[public protocol](https://github.com/mistralai/mistral-vibe/blob/56f94359c8eceeb1480aed507d18c181400fbfb8/vibe/app_server/protocol.py),
[public values](https://github.com/mistralai/mistral-vibe/blob/56f94359c8eceeb1480aed507d18c181400fbfb8/vibe/app_server/models.py),
[callback acknowledgement](https://github.com/mistralai/mistral-vibe/blob/56f94359c8eceeb1480aed507d18c181400fbfb8/vibe/app_server/_unified_harness_backend_adapter.py),
[repeated approval semantics](https://github.com/mistralai/mistral-vibe/blob/56f94359c8eceeb1480aed507d18c181400fbfb8/vibe/app_server/_approval_prompts.py),
[Rust callback delivery](https://github.com/mistralai/mistral-vibe/blob/56f94359c8eceeb1480aed507d18c181400fbfb8/vibe/cli-rust/src/server/callback.rs),
[Rust incoming IDs](https://github.com/mistralai/mistral-vibe/blob/56f94359c8eceeb1480aed507d18c181400fbfb8/vibe/cli-rust/src/server/types.rs),
[Rust launch precedence](https://github.com/mistralai/mistral-vibe/blob/56f94359c8eceeb1480aed507d18c181400fbfb8/vibe/cli-rust/src/startup/launch.rs)
and [wheel launcher](https://github.com/mistralai/mistral-vibe/blob/56f94359c8eceeb1480aed507d18c181400fbfb8/vibe/cli/launcher.py).

`vibe_chat_native` imports the packaged production helper and uses a deterministic
native-protocol fixture. It checks preserved terminal correlation/account,
explicit selection, bounded snapshot plus native patches, input admission,
approval/question responses, withdrawal/revisions, opaque resources and native
replacement. Native integer server requests and delivery acknowledgements before
and during rich responses are exercised separately from semantic human answers.
Competing-terminal, preexisting response, unexplained withdrawal and cross-view
response fixtures check that an idempotent native acknowledgement cannot be
presented as proof that a later answer won. Focused cases also cover skipped
effects, post-admission internal errors, late replies after all 32 slots time
out, slot recovery, and live native entry/byte overflow without stopping the
original terminal. The fixture uses a shortened native request deadline; the
production command uses 55 seconds. It is not a stock-runtime test, and its
execution belongs to the selected package gate.

A stock Linux 3.2.2 Rust TUI and its original app server were separately exercised
with candidate managed assets and a controlled local model service. The
original session accepted rich input, streamed and completed an intact
Markdown/Mermaid answer, replayed an operation without a second model call and
kept the terminal alive after the rich view closed. This was source-asset native
qualification. The corrected typed stock probe selected the native `ask`
approval policy. It first displayed a native single-choice question in the
original Rust TUI and selected its answer with Enter; the next model request
contained that exact native tool result. It then answered a native
multiselect/freeform question with preserved `isOther` and accepted a native
file-tool approval through rich-chat operations. Both rich responses returned
native accepted receipts, and the same turn continued to completion. These
probes are not execution of a built provider package or the Logonomic desktop.
Package/host gate results are recorded in the implementation handoff.
External authenticated models/connectors, Windows, macOS, shared-server mode and
other runtime versions remain unqualified.
