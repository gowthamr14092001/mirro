# Architecture

```mermaid
flowchart LR
  B[Browser<br/>React, Yjs, IndexedDB] -- HTTPS --> A[API<br/>auth, permissions, comments, versions]
  B -- websocket via API --> S1[Sync 1]
  B -- websocket via API --> S2[Sync 2]
  A -- object edits, restores --> S1
  W[AI worker] -- finished AI edits --> S1
  S1 <-- updates, cursors --> R((Redis pub/sub<br/>or LISTEN/NOTIFY))
  S2 <--> R
  A -- events, job wake-up --> R
  R --> W
  S1 & S2 & A & W --> P[(Postgres)]
  W --> C[Claude API]
```

| Service | Code | Owns |
|---|---|---|
| Web client | `apps/web` | Canvas, local copy of the board, per-person undo |
| API | `apps/api` | Accounts, roles, share links, comments, versions, AI job queue. Also serves the web app and passes `/sync` websockets on, so there is one public address |
| Sync server | `apps/sync` | The live CRDT document of each open board. The only service that writes board content |
| AI worker | `apps/worker` | Takes jobs, calls Claude, lays out results |
| Shared code | `packages/shared`, `packages/server-kit` | Document model and layout; database, bus and auth |

**One rule shapes the rest: every change to a board goes through a sync server's live Yjs document.** A browser drag, a REST `PATCH`, an AI result and a version restore take the same path, so all of them are live, merged and saved in the same way.

## How conflicts resolve

A board is one Yjs document: `objects` is a map from id to a nested map of fields, and `text` is a `Y.Text`.

| Two people at once... | Result |
|---|---|
| change different fields (one moves, one recolours) | Both changes stay |
| type in the same note | Merged character by character |
| set the same field (both move it) | One value wins, the same one everywhere. Yjs orders concurrent writes by client id, not by clock, so wrong clocks do not matter |
| vote on the same note | Both votes count: each person writes their own key (`v:{user id}`), where a shared counter would lose one |
| edit and delete the same object | The delete wins; undo brings it back |

REST text edits are turned into the smallest insert and delete (`setText` in `packages/shared/src/doc.ts`), so a `PATCH` does not wipe what someone is typing. A connector whose shape vanished falls back to its stored line.

**Offline.** The browser keeps the document in IndexedDB and a service worker keeps the app itself. On reconnect both sides exchange state vectors ("what I have seen") and send only what the other lacks. There is no separate offline queue that could go wrong.

## How snapshots and updates are stored

- `board_updates` is an append-only log. A sync server batches edits for 15 ms, or less when a REST call is waiting, merges them and inserts one row.
- `board_snapshots` holds one compacted state per board.
- **A board is its snapshot plus every remaining row, in any order.** Yjs updates commute and applying one twice does nothing, which makes the rest simple.

After 200 rows, compaction merges the snapshot and the log in one transaction, then deletes exactly the rows it read, by id. A row that commits late is not in that list and is picked up next time. Loading reads both tables in one statement, so it cannot fall between the two halves.

**What "Saved" means.** REST calls return, and browsers get an acknowledgement, only after the commit. If a sync server dies before that, the browser still has the edit and sends it again on reconnect.

**Versions** are plain JSON copies of the objects in `board_versions`: every 10 minutes while a board changes, on request, and just before a restore. A restore works out the difference to the current board and applies it as a new edit. History is never rewritten, so offline edits still merge afterwards and the restore itself can be undone.

## How AI edits stay undoable for everyone

1. The API stores a job in `ai_jobs`. A worker claims it with `FOR UPDATE SKIP LOCKED` and a lease, so a crashed worker's job is picked up by another.
2. Claude returns data only, checked against a schema: themes, or nodes and edges. Positions come from our code (`packages/shared/src/layout.ts`), so nothing lands on top of existing work.
3. The worker reads the board again, because people kept editing, and sends one edit to the sync server.
4. The sync server applies it in **one transaction** together with a journal entry in the document's `edits` map: what was created, and before and after values for what was changed.

There are two ways back:

- **The person who asked presses Ctrl+Z.** The server marks the update with their user id, and their browser adds it to their own undo stack.
- **Anyone who can edit presses Undo** in the message or the AI panel, now or days later. That runs the journal entry backwards. A field is put back only if it still holds the value the AI gave it, so work done on top is kept.

Other people's Ctrl+Z deliberately does not touch AI edits: undoing your own typing should not remove a diagram that appeared meanwhile. The job id is the edit id, so a retried job cannot land twice.

Text on the board is untrusted input to the model. It is sent marked as data, the model has no tools, and the worst a hostile note can do is produce odd labels that one click removes. If the model fails twice or the daily limit is reached, basic rules do the job and the result says so.

## Two sync instances

Instances never talk directly. After committing a row, an instance publishes it, and the others apply it to their copy. Publishing after the commit, and subscribing before loading, means a joining instance sees each update in Postgres or on the bus. The bus may lose messages: every instance also re-reads the board from Postgres every 20 seconds, every 3 seconds while the bus is down, and after it reconnects. Without Redis, boards still open and save; people on different instances just see each other's edits a few seconds late, without cursors. REST calls for one board go to one instance, so a read sees the write before it.

## On Vercel

The same services run inside one function (`deploy/vercel/server.ts`), and Vercel runs as many copies of it as it needs. Each copy is a sync instance like any other, with three differences:

- **A copy without open requests is frozen**, and wakes up with an old board in memory. So before a REST call touches a board, the copy reads the update rows it has not seen (by id, in one query). A write on one copy is therefore visible to the next read on any other.
- **Requests end after 300 seconds, websockets too.** The server asks browsers to reconnect after 280. They exchange state vectors as after any disconnect, so nothing is lost.
- **There is no process that is always awake.** The request that queues an AI job keeps its copy running until the job is done.

A browser opening a board also fetches the document over plain HTTP, gzipped, while the websocket is still connecting; the websocket then only sends what is missing.

Tabs nobody touches (3 minutes hidden, 20 minutes visible) disconnect and catch up when used again, because an open connection keeps a copy running.

## Permissions

Someone's role on a board is the higher of their workspace role and their board role. It is checked on every REST call and when a websocket opens. The sync server ignores document messages from viewers and commenters, whatever the client sends. When access changes, the affected sockets are closed at once; roles of open sockets are also re-checked every 10 seconds, in case that message is lost. Names on cursors come from the token and cannot be faked. A board you cannot see answers 404.

## Data model

```mermaid
erDiagram
  users ||--o{ workspace_members : ""
  workspaces ||--o{ workspace_members : "role"
  workspaces ||--o{ boards : ""
  boards ||--o{ board_members : "role"
  users ||--o{ board_members : ""
  boards ||--o{ share_links : "role"
  boards ||--o| board_snapshots : "compacted state"
  boards ||--o{ board_updates : "update log"
  boards ||--o{ board_versions : "JSON copy"
  boards ||--o{ comments : "object_id, parent_id"
  comments ||--o{ notifications : ""
  users ||--o{ notifications : ""
  boards ||--o{ ai_jobs : ""
```

## Trade-offs

| Choice | Instead of | Because | Cost |
|---|---|---|---|
| Objects as DOM elements | Drawing on a canvas | Real text editing, accessible and testable content | Needed work to stay fast: no transform or clip per object, and only nearby objects are rendered above 400 |
| Comments in Postgres | In the document | Commenters must not be able to write to the document; mentions need queries | Not available offline |
| Own small sync server | Hosted service or y-websocket | Roles, commit acknowledgements, tagged AI edits | More code to maintain |
| Job queue in Postgres | A queue service | One less thing to run, and jobs commit with their data | Not for thousands of jobs per second |
| 45-day signed tokens | Sessions in the database | No lookup, simple across services | A stolen token works until it expires; removing access to a board is still immediate |
| Whole board in memory while open | Loading parts | Simple, and 2,000 objects are small | Boards of 50,000 objects would need splitting |

## Next

Email notifications, editing an existing diagram by instruction, and moving old versions to object storage.
