# Exact declaration recovery: bounded verification optimization

Follow-up to the default-off pilot at c69476a. **No change to ordinary retrieval or ordinary strict discovery concurrency.** The experimental exact-name rescue still only runs in an explicitly uncached, fast, offline local-native lookup with zero baseline hits and a fully verified locally parsed TypeScript graph.

## Implementation
- Lazy graph name lookup rejects a cold graph, absent name or ambiguity before opening the index sidecar. Explicit bypass skips unused persistent-cache identity work.
- A private raw-hash callback from the same locally published graph rejects unexpected eligible paths or a mismatch immediately (active read batches drain before rejection). Current raw bytes, final manifest generation, exact path membership/count, access, current generation and graph recheck still required.
- Sidecar freshness uses exact byte revision from the same initial validated parse and a fresh final read/digest, with provider, flag and store identity fences. It rejects even metadata-only rewrites.
- Asynchronous proof reads are bounded to 16 small files per batch (normal strict discovery remains 4); any oversized file serializes that asynchronous batch. The lstat size is a scheduling hint, not a hard process-memory ceiling.
- Known local Linux filesystem types may use the cooperative small-file verifier. It checks device/inode, no-follow + non-blocking descriptor open, regular file and size before reading, post-read identity/size/mtime/ctime, and raw SHA-256; only 64 KiB + 1 of source buffer per small file. It yields at batch boundaries and after an elapsed 4ms slice. Directory mount detection and root filesystem classification are asynchronous; large files, other devices, unknown filesystems and Windows use async reads. One OS call can still block; filesystem classification is a heuristic and not a claim of atomic snapshots or guaranteed latency. Set CE_FAST_EXACT_GRAPH_ASYNC_ONLY=true to force the asynchronous path. The primary CE_FAST_EXACT_GRAPH_RESCUE remains disabled by default.
- No credentials, historic data, Qwen or other model; no persistent caching of rescued results. Existing ranking stays unchanged for nonempty individual requests.

## Final warm Linux ext4 comparison
Exact previous candidate and optimized compiled source, deterministic fictional 2 KiB TypeScript sources in partitioned directories, rare class at last alphabetical filename, top_k=5, same fixture construction and index configuration, 2 independent processes per implementation, alternating ABBA order, 6 uncached enabled/disabled samples per size per process. Medians pooled across 12 samples, milliseconds. No concurrent test workload in final benchmark. Actual direct local service lookup, not total MCP latency or Windows timing.

| Eligible files | Prior pilot median | Optimized pilot median | Lower median | Correct top-1, each |
|---:|---:|---:|---:|---:|
| 186 | 37.5 | 22.5 | 40.0% | 12/12 |
| 1,000 | 194.7 | 56.5 | 71.0% | 12/12 |
| 3,000 | 407.0 | 189.1 | 53.5% | 12/12 |
| 10,000 | 1,407.9 | 469.1 | 66.7% | 12/12 |

With rescue disabled this intentionally difficult query returned 0/12 correct top-1 hits in both versions (12/12 misses). Disabled-path medians varied between processes; no speedup claimed for normal search. Maximum 10k pilot sample was 1,759.6ms prior vs 627.6ms candidate; small samples are not p95 guarantees.

The forced asynchronous fallback on Linux (one independent process, 6 samples, not a Windows benchmark) recovered 6/6 at 1,000 and 10,000 files, medians 185.5ms and 1,176.7ms. The mixed corpus with one oversized file per 100 (1,000 files total) returned no rare rescue in either version or forced async mode. This is a conservative limitation, not proven successful mixed-corpus speed. Direct tests still verify bytes and same-size edits in large-file discovery. End-of-process RSS samples are not peak memory measurements.

## Acceptance
Retain as a separate default-off candidate. Actual Windows/real-repository compatibility and representative workload accuracy are still required before enabling universally. Benchmark warm synthetic data only. No claim of unlimited context, global retrieval accuracy, full parser coverage, hard event-loop or filesystem-latency bounds. Full raw proof remains O(eligible bytes), intentionally.
