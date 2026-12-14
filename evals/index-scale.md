# How does the local index scale?

Build the server, then run this opt-in synthetic benchmark:

```sh
npm run build
node evals/runIndexScale.mjs > index-scale.json
```

The default sizes are 1,000, 5,000 and 10,000 short TypeScript files. Use
`--sizes=20,100` for a quick correctness run. To compare two trusted checkouts,
pass `--dist=/absolute/path/to/compiled/dist` for each one, using the same
runner, sizes, machine and Node version. Run the builds sequentially and
alternate the order for repeats; one run is not a reliable comparison.

Each size starts a fresh Node process and generates a separate temporary project.
It uses offline local retrieval with persisted index state and the ordinary graph
path, never a user's workspace or model account. Do not pass a dist directory
from untrusted code. On normal completion or an assertion failure the generated
project is removed; a forcibly terminated process may leave a `ce-index-scale-`
directory under the system temporary directory.

The report times the first build, a one-file edit, add, delete and retry. Search,
freshness, and graph-symbol checks confirm the updates outside the write times. The benchmark invokes the same change handler used by the watcher,
not the watcher's OS notification or debounce path. Status checks are measured
separately. A simulated unreadable edit must keep the saved index intact and
leave the index stale until a successful retry. The benchmark also checks that
a file in a dependency folder is excluded.

Each measured phase counts synchronous and asynchronous source-file reads and
distinct paths. A source can be read multiple times, so total reads may exceed
corpus size. The counters cover source reads through `readFile` and
`readFileSync`, not streams, file handles, or index-artifact reads. The report
records hashes of the emitted service, graph, and ignore compiler modules.
Memory is the Node process's lifetime peak RSS in KiB.
This measures one workload of small synthetic files, not all repositories,
OS cold caches, or typical Windows laptop speed.
