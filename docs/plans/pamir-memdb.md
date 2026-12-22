# An in-memory database for pamird's state, in a repository of its own

A proposal, not built, and a follow-up to docs/plans/pamir.md and to
`pamir-database` as built. It moves what a role's state is (its
tables, their indexes, and the writing of a change into them) out of
each role's own code and into one crate, in a repository of its own, as
HashiCorp keeps go-memdb apart from Nomad and Consul. Pamir then writes
no `apply`, and a role's `decide` writes into a transaction in place of
listing its writes. The crate persists nothing: the database thread
still stores every commit in redb, as it does now. Nothing here is
built, and the working name is `memtables` ("Open questions").

## What pamird has now

Each role implements `Records`, and the database thread owns the rest:

- **`decide(&State, Change)`** reads the role's state, and refuses the
  change or names the records it writes, as a `Vec<Write>`.
- **`apply(&mut State, &Write, commit)`** folds one write into the
  state: the records, and whatever the role keeps beside them for
  `decide` to read, such as the pods on a node or a namespace's total
  memory. A start rebuilds the state by applying every stored record, in
  the store's order, so `apply` must not depend on order.
- **The state** is the role's own type, built of `imbl`'s persistent
  maps, so that the thread decides against a copy that costs a pointer,
  and publishes it as an immutable snapshot for the loop.

So every role writes, by hand, the same three things: a map per kind,
an `apply` that keeps each map and each index beside it current, and a
`decide` that builds its list of writes. Each new kind adds arms to all
three. None of it is specific to the role, except which indexes it
needs.

## What go-memdb is

go-memdb is "a simple in-memory database built on immutable radix
trees", with "Atomicity, Consistency and Isolation" and no durability.
Nomad's and Consul's state stores are built on it, and write into it
each commit they read from Raft's log. Its API (read, 2026-12-14, from
its README and its documentation for v1.3.5):

- **A schema.** A `DBSchema` holds `TableSchema`s, and each table holds
  `IndexSchema`s, each with a name, `Unique`, `AllowMissing`, and an
  `Indexer` that turns an object into the bytes it is found by. The
  indexers it ships cover a field of each common type, a slice or a map
  of strings, a compound of several (`CompoundIndex`), and a condition
  (`ConditionalIndex`).
- **Transactions.** `Txn(write bool)`. One writer at a time, and any
  number of readers, which never lock. A write transaction inserts and
  deletes, and `Commit` or `Abort` ends it. Reads find the first or last
  match of an index, or iterate exact, prefix (`<index>_prefix`), and
  lower-bound matches.
- **Snapshots.** `MemDB.Snapshot()` and `Txn.Snapshot()` give a version
  no later write changes, at the cost of keeping a root.
- **Changes.** After `TrackChanges`, `Changes()` gives each object a
  transaction changed, with its value before and after, collapsed to
  its net effect.
- **Watches.** `FirstWatch` and an iterator's `WatchCh` give a channel
  that closes once a later commit changes that query's result, and a
  `WatchSet` waits on several.

go-memdb is licensed MPL-2.0. This crate takes its ideas, not its code.

## The crate

`memtables` is an in-memory database of typed records, in tables, with
declared indexes, write transactions, immutable snapshots, and the
writes of each commit. It does no I/O, starts no thread, and links no
C. It is generic: nothing in it names Pamir, a role, or a kind.

### Tables and indexes

A table holds records of one Rust type, which implements `Row`:

```rust
pub trait Row: Clone + Send + Sync + 'static {
    /// The table's name.
    const TABLE: &'static str;
    /// The primary key, unique in the table.
    fn key(&self) -> Key;
    /// Every other index the table keeps, and each one's key for this
    /// row, or none where the row has no value for it.
    fn indexes() -> &'static [Index<Self>];
}

pub struct Index<R> {
    pub name: &'static str,
    pub unique: bool,
    pub keys: fn(&R) -> Vec<Key>,
}
```

A `Key` is bytes, in an encoding that sorts as its parts do: strings,
integers, and tuples of them, so that a compound index sorts by its
first part and then its next. FoundationDB's tuple layer and go-memdb's
indexers keep their keys the same way. So one key type serves every
index, a prefix of a key finds every row under it, and a range reads in
order. An index's `keys` gives several keys for a row that is found by
each, such as a pod by each of its labels, and none for a row the index
leaves out, as `AllowMissing` and `ConditionalIndex` do.

A database's schema is the list of its tables, and each table is one
persistent ordered map from primary key to row, and one from each
index's key to the primary keys under it. Both are `imbl`'s `OrdMap`,
as pamird's state is now, so a copy of the whole database is a pointer.
go-memdb uses radix trees. An ordered map gives the same prefix and
range reads, and `imbl` is already in Pamir's tree.

### Transactions

```rust
let mut tx = db.write();          // a copy of the database's root
let pod = tx.get::<Pod>(&key);    // by primary key
let on_node = tx.find::<Pod>("node", &node);   // by an index, in order
tx.put(pod)?;                     // insert or replace; a unique index refuses a duplicate
tx.remove::<Pod>(&key);
let saved = tx.savepoint();
// ...
tx.rollback_to(saved);            // undo what came after, at no cost
let (db, writes) = tx.commit();   // the new database, and what was written
```

A write transaction holds a copy of the database's root, and every
write changes the copy, with each index kept current. `commit` gives
the new root and the writes. Dropping the transaction is its abort.
Since the maps are persistent, a savepoint is a copy of the root, and
rolling back to it is putting the copy back. go-memdb has no
savepoints. pamird needs them, since one commit holds several changes,
and a refusal undoes its own change alone ("How pamird uses it").

A `put` that a unique index refuses returns an error, and writes
nothing. A read transaction is a snapshot: `db.read()`, or the database
itself, since a database is never changed in place.

### Writes

A commit's writes are a list of every row it changed, with the table,
the key, and the row before and after, collapsed to each row's net
effect, as go-memdb's `Changes()` is. They are what a caller stores, and
what a watch is told. The crate keeps no history of them. They are named
writes because a change, in pamird, is what a role is asked to do, and
one commit holds several.

### Watches

The first version gives a commit's writes, and nothing more: a caller
that serves watches matches them against what each watch asked for. A
watch on a query's result, as go-memdb's `WatchCh` is, waits for
pamird's API to say what its watches are ("Open questions").

## How pamird uses it

- **A role's state is a `memtables` database.** Each kind of record is
  a table, its primary key the kind's key, and its indexes declared
  where the role's records are, in `pamir-records`. A kind's
  table name stays its store's table, as each role's `Record` union
  names it.
- **`apply` goes.** The database thread writes a stored record into the
  database with `put`, so a start rebuilds the state, indexes and all,
  from the store, in any order. Each record keeps the number of the
  commit that last wrote it, which the thread sets.
- **`decide` writes into a transaction.**
  `decide(&mut Tx, Change) -> Result<Stored, Refusal>`. It reads and
  writes the transaction as it goes, and a unique index's refusal is a
  refusal of the change. The thread takes a savepoint before each
  change, and rolls back to it where `decide` refuses, so each change is
  decided against the state the changes before it in its commit left,
  as now.
- **The thread stores the commit's writes.** A row after the commit is a
  put, and a row with none after it is a removal. The rest of the thread,
  its store, its commits, its rewrites, and its failures, is as built.
- **Snapshots are as now:** the committed database, published for the
  loop.

So a role's code is its records, each with its key and indexes, and its
`decide`. Adding a kind is a field of the role's `Record` union, a Rust
type with its indexes, and the `decide` arms that write it.

## Why a repository of its own

- **It is generic.** Nothing in it is Pamir's, as nothing in go-memdb is
  Nomad's. Kept apart, it cannot grow a dependency on a role, and its
  API is designed for any caller.
- **It is tested apart.** Its tests hold every index to a model, and
  run in its own CI, quickly, with none of Pamir's.
- **Others can use it.** A Rust in-memory database with typed indexes,
  transactions, and snapshots, in the way go-memdb is one in Go, may
  serve more than pamird. No such crate is in wide use that this plan
  knows of. native_db, which has secondary keys and watches, is a
  persistent store on redb 2, and was set aside for pamird's store for
  that reason.

It costs a second repository's CI, releases, and review, and a change
that spans both repositories lands in two steps.

## Dependencies and licenses

- **`imbl`, under MPL-2.0+.** Pamir's `deny.toml` allows MPL-2.0 for
  `imbl` and `imbl-sized-chunks` alone, and the crate would carry the
  same terms to its own callers. Its own license is Pamir's: MIT or
  Apache-2.0.
- **How Pamir takes it.** Pamir's `deny.toml` refuses git sources, and
  its Cargo takes no version younger than a week. While the API
  settles, Pamir takes a pinned git revision, with `deny.toml` allowing
  that one repository. Once it is stable, Pamir takes releases from
  crates.io, and the week's wait applies to them as to any crate.
- **Nothing else** at run time. Its tests may use `proptest` or a
  model of their own.

## Memory

pamird locks all its memory, so every index is locked RAM: each holds
every key it indexes, and the primary keys under it. A role declares
only the indexes its `decide` reads. pamird's measurements of its
database threads, still to be made, count the state's size with and
without its indexes, on the records plan's first records.

## Tests

- **A model.** Every write transaction runs against the crate and a
  plain `BTreeMap` model of each table and index, and each read holds to
  the model's answer, over generated sequences of puts, removals,
  savepoints, rollbacks, and commits.
- **Snapshots.** A snapshot taken before a commit reads as it did, after
  any number of later commits.
- **Writes.** A commit's writes, applied to the database before it,
  give the database after it.
- **Unique indexes.** A duplicate is refused, and the transaction is as
  it was before the `put`.
- **Keys.** The encoding sorts as its parts do, for every type it
  encodes, with generated values.

## Open questions

- **Its name.** `memtables` is a working name, and crates.io's names
  need checking.
- **Typed or byte keys.** Byte keys in a sorting encoding serve every
  index with one type, as go-memdb's do. Typed keys catch a wrong
  lookup when the program compiles, at the cost of a type per index.
- **How indexes are declared.** By hand, as above, or by a derive macro
  on the row's type, or from options in the role's `.proto` files, where
  each kind's message is.
- **Watches.** Whether pamird's API needs a watch on a query's result,
  as go-memdb's are, or only each commit's writes.
- **Where it begins.** In its own repository from the first commit, or
  as a crate in Pamir's workspace that has no dependency on the rest,
  moved out once its API holds. The second is cheaper while the records
  plan shapes the API, and the move is a copy.

## Order of work

1. **The crate**, with tables, indexes, transactions, savepoints,
   snapshots, and writes, and the tests above, in its own repository.
2. **`pamir-database` on it.** `Records` gives a schema and a
   `decide` over a transaction, the thread rebuilds the state with
   `put`, takes a savepoint before each change, and stores each commit's
   writes. Its tests' records become a table with an index. Nothing of
   the store changes.
3. **The records plan** declares each role's kinds and indexes on it.
4. **Watches**, when the API plan designs them.
