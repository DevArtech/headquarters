# Local brain: faster start (page-locked memory under WSL 2)

Status: measured and prototyped (2026-11-07). Not adopted: the store, the installed build and Headquarters'
config are unchanged. Work files: `~/.local/share/hq-exp/boot` (`bench/` the benchmarks, `strata-copy/` the
prototype build, `scripts/` the launchers, `results/` the CSVs, `run/` every start's logs, `pin-register.patch`).

## In short

- **The cost is not the pinning, but bringing 6 million pages in one at a time.** Under WSL 2 `cudaHostAlloc` (and
  `cudaHostRegister` on untouched memory) faults the pages in serially, at 0.3-0.8 s/GiB. Registering pages that
  are already there costs about 0.03 s/GiB, and faulting them in on 8 threads costs 0.1-0.2 s/GiB.
- **The fix:** take the complement as ordinary memory, fault it in on 8 threads, and register it with ONE
  `cudaHostRegister(Mapped|Portable)`. The threads must be let off the host thread's core, or they run one at a
  time. Opt-in with `STRATA_PIN_METHOD=register` (patch: `~/.local/share/hq-exp/boot/pin-register.patch`).
- **The result:** the complement's time before the copy fell from 14-15 s to 3-5 s. Server ready: **34.0 s → 22.7 s**
  (means of 3 back-to-back starts each, the way Headquarters starts it). Over all 26 starts: 36.1 s (16 store
  starts) against 26.9 s (10 patch starts).
- **Decode is unchanged as far as these runs can tell.** With the PCIe share fixed, both builds produce the same
  tokens. Decode speed varies a lot from one start to the next in both builds (about 55 or about 80 tok/s), and
  more than the builds differ.
- **Not worth it:** 2 MiB hugetlbfs pages (not available without root), chunked or multi-threaded registration
  (no faster, and it breaks the arena), and 2 MiB transparent huge pages (1-2 s faster, but 9 of 10 such starts
  decoded slowly).

## The problem

A start of the Local brain takes 33 to 49 s. In the engine log of the 21:42 start (Strata 9f7d977d, Qwen3.8 Flash
Next Gyro-S, resident RAM mode):

- GPU cache pre-fill: 6.6 s.
- `copied cache complement through layer 48/48 (22.81 GiB, 6 s)`.
- `mapped pinned cache complement ready: ... pinned 22.81 GiB in 24 s`.

The 24 s timer starts at `pin_t0` (`expert_source.cpp:3523`). Between it and the copy there is only planning (no
I/O) and one `cudaHostAlloc(&arena, 22.81 GiB, cudaHostAllocMapped | cudaHostAllocPortable)`
(`expert_source.cpp:3847`). So about 18 s go into that one call.

A note from reading `/proc/meminfo` while the steering server ran: its 22.8 GiB arena shows as `Shmem` (24.6 GB),
not as anonymous memory. Under WSL 2 the driver backs `cudaHostAlloc` with shared memory.

## Step 1: the methods at 1, 2 and 4 GiB

Measured 2026-11-07 16:35 PST, with nothing else on the GPU (742 MiB used) and 43 GB available. The benchmark is
`bench/pinbench.cu`, built with the venv's nvcc 13.0 for sm_120. Every test is its own process, run in a user unit
at nice 5. The CSVs are `results/step1.csv` and `results/step1-chunks.csv`. Times are medians of 2 runs, in seconds.

Settings: THP `enabled=[always]`, `defrag=[madvise]`, `shmem_enabled=[never]`. There are no hugetlbfs pages
(`HugePages_Total 0`, `nr_hugepages 0`): `mmap(MAP_HUGETLB)` fails with ENOMEM, and adding pages needs root. So
"2 MiB pages" below means transparent huge pages (`madvise(MADV_HUGEPAGE)` on 2 MiB-aligned memory). `AnonHugePages`
(from the process's `smaps_rollup`) confirms them: 1033 / 2057 / 4104 MiB at 1 / 2 / 4 GiB, and 8 MiB with 4 KiB pages.

"touch" means writing one byte per 4 KiB page (or per 2 MiB) on 8 threads before the registration. "fill" means a
memset of the whole buffer on 8 threads after pinning. "kernel" is a GPU kernel reading the mapped memory through
its device alias (zero-copy). "DMA" is 64 MiB `cudaMemcpyAsync` copies into VRAM.

| method | GiB | touch | pin | **total** | s/GiB | fill | unpin + free | kernel GB/s | DMA GB/s |
|---|---|---|---|---|---|---|---|---|---|
| (a) cudaHostAlloc(Mapped\|Portable) | 1 | - | 0.39 | **0.39** | 0.39 | 0.05 | 0.07 | 26.8 | 28.6 |
| | 2 | - | 0.93 | **0.93** | 0.46 | 0.11 | 0.16 | 26.6 | 28.7 |
| | 4 | - | 1.70 | **1.70** | 0.42 | 0.21 | 0.26 | 26.9 | 28.7 |
| (b) 4 KiB pages, cudaHostRegister, no touch | 1 | - | 0.31 | **0.31** | 0.31 | 0.05 | 0.04 | 27.0 | 28.7 |
| | 4 | - | 1.83 | **1.83** | 0.46 | 0.20 | 0.17 | 26.9 | 28.7 |
| (b) 4 KiB pages, touched, cudaHostRegister | 1 | 0.08 | 0.03 | **0.10** | 0.10 | 0.05 | 0.05 | 27.0 | 28.7 |
| | 2 | 0.25 | 0.07 | **0.32** | 0.16 | 0.11 | 0.11 | 26.5 | 28.6 |
| | 4 | 0.40 | 0.12 | **0.52** | 0.13 | 0.21 | 0.18 | 26.9 | 28.7 |
| (c) THP, no touch, cudaHostRegister | 1 | - | 0.51 | **0.51** | 0.51 | 0.05 | 0.03 | 26.9 | 28.7 |
| | 4 | - | 1.72 | **1.72** | 0.43 | 0.21 | 0.11 | 26.9 | 28.6 |
| (c) THP, touched, cudaHostRegister | 1 | 0.16 | 0.03 | **0.19** | 0.19 | 0.05 | 0.03 | 26.9 | 28.6 |
| | 2 | 0.40 | 0.06 | **0.46** | 0.23 | 0.11 | 0.07 | 26.8 | 28.6 |
| | 4 | 0.58 | 0.10 | **0.68** | 0.17 | 0.21 | 0.10 | 26.9 | 28.7 |
| (c) MAP_HUGETLB | all | - | - | **ENOMEM** | | | | | |
| (d) register in 256 MiB / 1 GiB chunks, 1 / 4 / 8 threads | 4 | 0.22-0.42 | 0.12-0.15 | **0.35-0.57** | 0.09-0.14 | | | 26.6-27.0 | 28.5-28.7 |
| (e) cudaHostAlloc in 256 MiB / 1 GiB chunks, 1 / 4 / 8 threads | 4 | - | 2.35-2.60 | **2.35-2.60** | 0.59-0.65 | 0.22 | 0.28-0.39 | 26.0-26.8 | 28.1-28.7 |

What this shows:

- **The cost is bringing the pages in, not page-locking them.** Registering pages that are already there costs
  about 0.03 s/GiB, with 4 KiB or 2 MiB pages alike. When the driver brings the pages in itself (`cudaHostAlloc`,
  or `cudaHostRegister` on untouched memory), it costs 0.3 to 0.5 s/GiB, at the same rate either way. Touching the
  pages first on 8 threads costs 0.08 to 0.15 s/GiB. So the per-page cost exists, but most of it is the driver
  faulting pages in serially, not the GPU mapping.
- **More threads do not help the driver.** Chunked registration from 4 or 8 threads takes the same time as from 1
  (the driver serialises it), and chunked `cudaHostAlloc` is slower than one call.
- **Chunks break the arena.** A `cudaMemcpyAsync` that spans two adjacent registrations fails with
  `invalid argument` (every chunk size and thread count). Registered from 4 or 8 threads, the chunks' device
  aliases are not always contiguous ("alias-NOT-contiguous" in the CSV). The complement needs one contiguous range
  with one alias, so methods (d) and (e) are out.
- Every method reads at full speed from the GPU: 26-27 GB/s zero-copy, 28.6 GB/s DMA (the link's 28.6 GB/s
  probe). Under WSL, registered memory gets a device alias that differs from its host address (`dptr!=host`), while
  `cudaHostAlloc` memory gets the same address. Strata always reads the complement through
  `cudaHostGetDevicePointer`'s alias (`complement_device_`, `expert_source.cpp:4769`), and its own paced path already
  makes registered arenas, so this is safe.
- `cudaHostAlloc` memory shows as `Shmem` (+1024 MiB per GiB). Registered memory is anonymous memory (Shmem +0).
- `cudaHostAlloc` timing varies run to run: the 1 GiB smoke test took 0.68 s, and the matrix median was 0.39 s.

## Step 2: the best methods at 12 GiB

The same machine, 3 runs each (`results/step2.csv`), in seconds:

| method | touch | pin | **total** | s/GiB | fill | unpin + free | kernel GB/s | DMA GB/s |
|---|---|---|---|---|---|---|---|---|
| cudaHostAlloc | - | 7.51 / 3.70 / 4.28 | **3.7-7.5** | 0.31-0.63 | 0.61-0.65 | 0.75-0.90 | 22.4-26.9 | 27.6-28.7 |
| 4 KiB, touched, register | 1.46 / 1.30 / 1.39 | 0.43 / 0.40 / 0.35 | **1.75-1.89** | 0.15 | 0.66-0.67 | 0.60-0.66 | 26.2-26.7 | 28.5-28.6 |
| **THP, touched, register** | 1.20 / 1.04 / 1.24 | 0.37 / 0.34 / 0.34 | **1.38-1.57** | **0.12** | 0.62-0.70 | 0.35-0.39 | 25.9-27.0 | 27.9-28.7 |
| 4 KiB, no touch, register | - | 4.46 / 3.15 / 3.61 | **3.2-4.5** | 0.26-0.37 | 0.61-0.71 | 0.50-0.57 | 26.5-26.9 | 28.3-28.7 |

The best method scales linearly or better: THP touched + one registration takes 0.19, 0.17 and 0.12 s/GiB at 1, 4
and 12 GiB (12.0 GiB of AnonHugePages at 12 GiB). At 22.8 GiB that projects to about 2.7-3 s, where
`cudaHostAlloc` projects to 7-14 s (and measured about 18 s in the real start). The first `cudaHostAlloc` after a
large free was the slowest (7.5 s), which fits pages that WSL has given back to Windows and must fault in again.

## Step 3: the prototype in a copy of the build

**The copy.** `strata-copy/` holds copies of the store's `src/` and `build/`. `scripts/build-copy.sh` compiles only
`src/core/expert_source.cpp`, with build.ninja's own compile line, swaps the object into the copy's
`libstrata_engine.a`, and relinks with build.ninja's link line. Checked: that compile line gives an object
byte-identical to the store's, and relinking the store's objects gives the store's binary byte for byte
(`fb66dce0…`). So the copy differs from the store only by this patch. With `STRATA_PIN_METHOD` unset, it runs the
original code path. The final binary is `b2f57c29…`.

**How a start was timed.** `scripts/start1.sh` starts the server as `strataLaunch` does: the same engine args,
environment, run.json shape and `server.py`, in a run folder of its own, on a free port (never 8766). First the
model files' page cache is dropped (`POSIX_FADV_DONTNEED` on the GGUF, the pack and the MTP files), so every start
is cold, as after a Headquarters stop. "Ready" is the time until `/health` answers. Then one chat request runs
(300 tokens, temperature 0, the same prompt every time) for the decode speed, and the server stops cleanly. Every
start ran in a user unit at nice 5, with the GPU otherwise empty. The lowest MemAvailable during any start was
17.3 GB.

**What the real start showed, in order.**

1. The first try (rows 2, 5, 8) faulted the pages in on 8 threads and still took 15.7-18.4 s. The engine pins its
   host thread to core 0 (`--host-core first`), and threads it starts inherit that, so the 8 threads ran one at a
   time. Letting each touch thread onto every core (`sched_setaffinity`, as upstream's NUMA toucher already does)
   brought it to 2.4-5.5 s.
2. `register-late` (rows 3, 6, 9) let the copy fault the pages in and registered afterwards (0.5-0.6 s). But the
   copy's 6 threads are pinned the same way, and the copy grew from 6 s to 16-20 s. Dropped.
3. The copy itself (5-32 s) and the GPU pre-fill (1.8-11.3 s) vary a lot from start to start, in both builds. The
   pre-fill runs before the changed code and swapped sides depending on which build ran before: interleaved, the
   patch's pre-fills were slow; back to back, the store's were. So "before copy" (complement time minus the copy's
   time) is the clean measure of this change, and "ready" carries the noise of the other two.
4. Decode speed has two modes, about 55 and about 80 tok/s, set at start. The engine measures the CPU pool on the
   first request ("CPU pool takes N us per missed expert"), and that sets the PCIe share: 0.75 or 0.80 gave about
   80 tok/s, 0.85 or 0.90 about 55, with a different reply text for each share. With `--pcie-frac 0.80` fixed
   (rows 30-33), both builds gave the identical reply and identical cache hits, and the speed still split: store
   79.5 / 59.9, patch 61.1 / 74.1. So the mode belongs to the start, not to the build.
5. 2 MiB pages (rows 2, 5, 8, 11, 13, 15, 17, 19, 21, 23): the time before the copy was 3-5 s once the affinity
   was fixed, but 9 of the 10 THP starts were in the slow mode. That happened in 6 of 16 `cudaHostAlloc` starts, and in 6 of 10 starts with 4 KiB pages. The
   benchmark shows no slower CPU reads of THP memory (41-44 GB/s on 8 threads, the same for every type,
   `results/cpuread.csv`), and kcompactd/khugepaged did no work during the starts. So the cause is not found. With
   this sample it may be a real effect (Fisher's exact test, 9/10 slow against 6/16: p = 0.014), so the patch uses
   4 KiB pages and keeps THP behind `STRATA_PIN_PAGES=thp`.

**The result (the final binary, `STRATA_PIN_METHOD=register`, 4 KiB pages).**

| | store (cudaHostAlloc) | patch | |
|---|---|---|---|
| back to back, 3 starts each: ready | 34.5, 34.0, 33.5 s (**mean 34.0**) | 24.3, 24.4, 19.3 s (**mean 22.7**) | -11.3 s |
| the same starts: before the copy | 15, 14, 14 s | 3, 5, 5 s (page-in 2.4-4.4 s + register 0.6-0.7 s) | -10 s |
| interleaved, 3 starts each: ready | 47.1, 31.9, 28.4 s (mean 35.8) | 32.7, 23.9, 21.9 s (mean 26.2) | -9.6 s |
| every start of the build: ready | 16 starts, mean 36.1 s (28.4-47.1) | 10 starts, mean 26.9 s (19.3-41.2) | -9.2 s |
| every start of the build: before the copy | mean 15.6 s (11-23) | mean 4.5 s (3-6) | -11.1 s |
| decode, back to back | 56.0, 81.4, 57.8 tok/s | 59.5, 54.6, 81.1 tok/s | same band |
| decode, `--pcie-frac 0.80` fixed (same tokens) | 79.5, 59.9 tok/s | 61.1, 74.1 tok/s | same band |
| decode, every start | 10 of 16 fast (≥ 74 tok/s), mean 71.6 | 4 of 10 fast, mean 65.7 | p = 0.42: no difference shown |

The patch saves about 10-11 s of each start, from the 11-23 s before the copy. What is left of a start is mostly
the copy (5-20 s, which reads the 22.8 GiB from the drive) and the GPU pre-fill (2-7 s). Each start's numbers:

| # | build | ready (s) | pre-fill (s) | complement (s) | of it copy (s) | before copy (s) | page-in + register (s) | CPU pool µs/expert | pcie_frac | decode tok/s |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | store | 28.9 | 4.5 | 17 | 6 | 11 |  | 166 | 0.85 | 59.4 |
| 2 | register THP, touch pinned to CPU 0 | 39.6 | 7.7 | 25 | 8 | 17 | 15.7 + 0.6 | 125 | 0.80 | 77.8 |
| 3 | register-late THP | 35.0 | 7.4 | 19 | 18 | 1 | 0 + 0.6 (after copy) | 228 | 0.90 | 53.2 |
| 4 | store | 40.0 | 5.7 | 26 | 7 | 19 |  | 104 | 0.80 | 80.0 |
| 5 | register THP, touch pinned to CPU 0 | 40.6 | 5.2 | 27 | 10 | 17 | 16.2 + 0.5 | 197 | 0.85 | 53.0 |
| 6 | register-late THP | 41.6 | 8.1 | 21 | 20 | 1 | 0 + 0.5 (after copy) | 260 | 0.90 | 51.7 |
| 7 | store | 44.1 | 5.7 | 30 | 7 | 23 |  | 95 | 0.75 | 82.1 |
| 8 | register THP, touch pinned to CPU 0 | 42.6 | 5.6 | 28 | 9 | 19 | 18.4 + 0.5 | 188 | 0.85 | 56.3 |
| 9 | register-late THP | 38.5 | 11.3 | 17 | 16 | 1 | 0 + 0.5 (after copy) | 105 | 0.80 | 79.9 |
| 10 | store | 29.9 | 4.3 | 18 | 5 | 13 |  | 94 | 0.75 | 80.1 |
| 11 | register THP | 26.4 | 6.4 | 12 | 9 | 3 | 2.6 + 0.5 | 171 | 0.85 | 56.3 |
| 12 | store | 37.0 | 3.3 | 26 | 6 | 20 |  | 94 | 0.75 | 80.1 |
| 13 | register THP | 25.9 | 7.4 | 11 | 8 | 3 | 2.5 + 0.5 | 168 | 0.85 | 56.6 |
| 14 | store | 33.4 | 3.3 | 23 | 5 | 18 |  | 102 | 0.80 | 76.9 |
| 15 | register THP | 44.7 | 6.2 | 29 | 24 | 5 | 4.9 + 0.6 | 192 | 0.85 | 53.8 |
| 16 | store | 43.1 | 5.2 | 29 | 15 | 14 |  | 90 | 0.75 | 83.4 |
| 17 | register THP | 27.5 | 5.7 | 12 | 8 | 4 | 2.9 + 0.5 | 203 | 0.85 | 54.0 |
| 18 | register 4 KiB | 41.2 | 5.1 | 26 | 20 | 6 | 5.1 + 0.7 | 100 | 0.75 | 81.3 |
| 19 | register, system THP | 28.4 | 4.6 | 15 | 12 | 3 | 2.7 + 0.5 | 167 | 0.85 | 56.8 |
| 20 | store | 42.6 | 1.9 | 32 | 19 | 13 |  | 94 | 0.75 | 80.2 |
| 21 | register THP | 25.5 | 5.4 | 11 | 7 | 4 | 3.0 + 0.5 | 247 | 0.90 | 51.0 |
| 22 | register 4 KiB | 39.1 | 7.4 | 23 | 17 | 6 | 5.5 + 0.6 | 119 | 0.80 | 77.4 |
| 23 | register, system THP | 55.8 | 9.9 | 37 | 32 | 5 | 4.0 + 0.5 | 182 | 0.85 | 56.0 |
| 24 | store | 47.1 | 4.9 | 32 | 18 | 14 |  | 167 | 0.85 | 56.1 |
| 25 | **patch** (register 4 KiB) | 32.7 | 6.9 | 13 | 8 | 5 | 3.6 + 0.7 | 194 | 0.85 | 54.1 |
| 26 | store | 31.9 | 1.9 | 24 | 10 | 14 |  | 275 | 0.90 | 48.8 |
| 27 | **patch** (register 4 KiB) | 23.9 | 6.1 | 9 | 6 | 3 | 2.7 + 0.6 | 177 | 0.85 | 57.1 |
| 28 | store | 28.4 | 1.8 | 20 | 8 | 12 |  | 91 | 0.75 | 83.5 |
| 29 | **patch** (register 4 KiB) | 21.9 | 5.8 | 10 | 6 | 4 | 2.7 + 0.7 | 172 | 0.85 | 56.7 |
| 30 | store (pcie-frac 0.80) | 29.4 | 2.5 | 22 | 8 | 14 |  | fixed | 0.80 | 79.5 |
| 31 | **patch** (pcie-frac 0.80) | 20.8 | 6.0 | 9 | 5 | 4 | 3.1 + 0.6 | fixed | 0.80 | 61.1 |
| 32 | store (pcie-frac 0.80) | 39.1 | 3.6 | 28 | 6 | 22 |  | fixed | 0.80 | 59.9 |
| 33 | **patch** (pcie-frac 0.80) | 21.9 | 6.8 | 9 | 5 | 4 | 3.3 + 0.6 | fixed | 0.80 | 74.1 |
| 34 | **patch** (back to back) | 24.3 | 4.6 | 14 | 11 | 3 | 2.4 + 0.7 | 134 | 0.80 | 59.5 |
| 35 | **patch** (back to back) | 24.4 | 1.9 | 12 | 7 | 5 | 4.4 + 0.6 | 191 | 0.85 | 54.6 |
| 36 | **patch** (back to back) | 19.3 | 2.7 | 10 | 5 | 5 | 3.5 + 0.6 | 85 | 0.75 | 81.1 |
| 37 | store (back to back) | 34.5 | 6.9 | 22 | 7 | 15 |  | 201 | 0.85 | 56.0 |
| 38 | store (back to back) | 34.0 | 6.8 | 20 | 6 | 14 |  | 87 | 0.75 | 81.4 |
| 39 | store (back to back) | 33.5 | 6.0 | 21 | 7 | 14 |  | 175 | 0.85 | 57.8 |

Rows 1-9 are the first A/B (store, register with the touch on core 0, register-late). Rows 10-15 are store
against register THP with the affinity fix, 16-23 the page-size A/B, 24-29 the final interleaved A/B, 30-33 the
fixed PCIe share, and 34-39 back to back. Logs: `run/<build>-<id>/`.

**Not tried: starting the allocation at the very beginning of start-up.** After the fix, only 3-5 s are left before
the copy, so overlap could save those at most. The complement's size is known only once the GPU cache is sized and
filled. Taking it earlier means guessing an upper bound (all 24.0 GiB of experts) and holding it while the
pre-fill reads 7.6 GiB through the page cache, which is the memory pressure the #1250 guard exists for. Not worth
the risk for at most 5 s.

## The patch

File: `~/.local/share/hq-exp/boot/pin-register.patch` (sha256 `f2156887…`). It applies to commit 9f7d977d's
`src/core/expert_source.cpp` alone, and after `cgroup-root.patch` and `session-all-checkpoints.patch` (checked
with `git apply --check`). Pristine + the two HQ patches + this one is byte-identical to the file that was tested.
To adopt it, Headquarters would need to: copy it to `apps/hq/strata-patches/`, add it with its sha256 to the
config's `engine.patches`, add `"STRATA_PIN_METHOD": "register"` to the config's `env`, and let the store rebuild.
None of that was done.

```diff
HQ-PATCH(pin-register): Headquarters' own build of Strata 9f7d977d. Not from upstream; worth offering there as opt-in.

Under WSL 2 a start of the resident RAM mode spent 11-23 s in one cudaHostAlloc(Mapped|Portable) of the 22.8 GiB
cache complement (Qwen3.8 Flash Next Gyro-S, RTX 5060 Ti, 47 GB VM). The time is the driver bringing the pages in
one at a time (0.3-0.8 s/GiB, the same rate as a single thread faulting fresh pages under WSL), not the pinning:
registering pages that are already there costs ~0.03 s/GiB.

STRATA_PIN_METHOD=register takes the complement as ordinary 2 MiB-aligned memory in 4 KiB pages, faults its pages
in on 8 threads (each let onto every core: the host thread is pinned to one core by --host-core, and threads it
starts inherit that, which had the 8 threads run one at a time, 16-18 s), and page-locks it with ONE
cudaHostRegister(Mapped|Portable): the same zero-copy arena, freed by the path the paced registration already uses
(cudaHostUnregister + free). One registration on purpose: a cudaMemcpyAsync spanning two registrations is refused
(invalid argument), and registrations made from several threads get device aliases that are not always
contiguous. Any failure falls back to cudaHostAlloc. Unset, the code path is the original one.

Measured (docs/local-boot.md): time before the copy 14-15 s -> 3-5 s; server ready 34.0 s -> 22.7 s (means of 3
back-to-back starts each); same tokens with a fixed --pcie-frac; decode speed in the same per-start band.
STRATA_PIN_PAGES=thp asks for 2 MiB pages instead (~1-2 s faster), but 9 of 10 such starts decoded at 51-57 tok/s,
against 6 of 16 for cudaHostAlloc, so it is not the default.

--- a/src/core/expert_source.cpp
+++ b/src/core/expert_source.cpp
@@ -3741,6 +3741,7 @@
     const uint8_t* device = nullptr;
     bool pinned_ok = false;
     bool paced = false;         ///< #1250: the pages are taken in steps and page-locked afterwards
+    bool registered_whole = false;   ///< HQ-PATCH(pin-register): the whole arena registered in one call
     uint64_t locked = 0;
     uint64_t partial_pin = 0;   ///< CS-T: a registered prefix of a locked arena
     uint64_t lock_off = 0;      ///< where the working-set lock starts (after the registered prefix)
@@ -3843,7 +3844,75 @@
                                  "nothing placed\n");
         }
 #endif
+#if defined(__linux__)
+        // HQ-PATCH(pin-register): STRATA_PIN_METHOD=register takes the complement as ordinary memory, faults its pages
+        // in on 8 threads, and page-locks it with ONE cudaHostRegister (mapped, portable): the same zero-copy arena as
+        // cudaHostAlloc.  Under WSL 2 cudaHostAlloc brings the pages in one at a time: 11-23 s for a 22.8 GiB
+        // complement; faulted on 8 threads and registered, 3-5 s.  One registration: a copy that spans
+        // two registrations is refused (invalid argument), and their device aliases need not be contiguous.  Any
+        // failure falls back to cudaHostAlloc.  Measurements: Headquarters' docs/local-boot.md.
         if (pin && !paced) {
+            static const bool use_register = [] {
+                const char* v = std::getenv("STRATA_PIN_METHOD");
+                return v != nullptr && std::strcmp(v, "register") == 0;
+            }();
+            if (use_register) {
+                const auto r0 = std::chrono::steady_clock::now();
+                constexpr uint64_t kHuge = 2ull << 20;
+                const uint64_t len = (bytes + kHuge - 1) / kHuge * kHuge;
+                void* mem = nullptr;
+                if (posix_memalign(&mem, (size_t) kHuge, (size_t) len) == 0 && mem != nullptr) {
+                    // 4 KiB pages: 2 MiB pages (STRATA_PIN_PAGES=thp) started 1-2 s sooner, but 9 of 10 such starts
+                    // measured a slow CPU pool (167-247 us per missed expert), took a PCIe share of 0.85-0.90 and
+                    // decoded at 51-57 tok/s; cudaHostAlloc did that in 6 of 16 starts, 4 KiB pages in 6 of 10
+                    static const bool want_thp = [] {
+                        const char* v = std::getenv("STRATA_PIN_PAGES");
+                        return v != nullptr && std::strcmp(v, "thp") == 0;
+                    }();
+                    const bool thp = want_thp && madvise(mem, (size_t) len, MADV_HUGEPAGE) == 0;
+                    if (!want_thp) (void) madvise(mem, (size_t) len, MADV_NOHUGEPAGE);
+                    const unsigned nt = std::max(1u, std::min(8u, std::thread::hardware_concurrency()));
+                    const long ncpu = sysconf(_SC_NPROCESSORS_ONLN);
+                    std::vector<std::thread> touch;
+                    for (unsigned t = 0; t < nt; ++t)
+                        touch.emplace_back([=] {
+                            // the host thread is pinned to one core (--host-core) and its threads inherit that: let
+                            // these fault on every core, or the 8 threads run one at a time (measured 16-18 s, not ~2 s)
+                            cpu_set_t all;
+                            CPU_ZERO(&all);
+                            for (long c = 0; c < ncpu && c < CPU_SETSIZE; ++c) CPU_SET((int) c, &all);
+                            (void) sched_setaffinity(0, sizeof all, &all);   // this thread only
+                            const uint64_t a = len / 4096 * t / nt, b = len / 4096 * (t + 1) / nt;
+                            for (uint64_t i = a; i < b; ++i) ((volatile uint8_t*) mem)[i * 4096] = 0;
+                        });
+                    for (auto& t : touch) t.join();
+                    const auto r1 = std::chrono::steady_clock::now();
+                    void* alias = nullptr;
+                    if (cudaHostRegister(mem, (size_t) len, cudaHostRegisterMapped | cudaHostRegisterPortable) == cudaSuccess) {
+                        if (cudaHostGetDevicePointer(&alias, mem, 0) == cudaSuccess && alias != nullptr) {
+                            arena = mem;
+                            device = (const uint8_t*) alias;
+                            partial_pin = bytes;      // the whole arena: complement_registered_, not partial (below)
+                            registered_whole = true;
+                            note = "page-locked and mapped (registered" + std::string(thp ? ", 2 MiB pages" : "") + ")";
+                            std::fprintf(stderr, "FileExpertSource: STRATA_PIN_METHOD=register: pages in %.1f s (%u threads%s), "
+                                                 "registered in %.1f s\n",
+                                         std::chrono::duration<double>(r1 - r0).count(), nt, thp ? ", MADV_HUGEPAGE" : "",
+                                         std::chrono::duration<double>(std::chrono::steady_clock::now() - r1).count());
+                        } else {
+                            (void) cudaGetLastError();
+                            (void) cudaHostUnregister(mem);
+                        }
+                    } else (void) cudaGetLastError();
+                    if (arena == nullptr) {
+                        std::fprintf(stderr, "FileExpertSource: STRATA_PIN_METHOD=register failed; cudaHostAlloc instead\n");
+                        std::free(mem);
+                    }
+                }
+            }
+        }
+#endif
+        if (pin && !paced && arena == nullptr) {
             const cudaError_t allocated = cudaHostAlloc(&arena, (size_t) bytes,
                                                          cudaHostAllocMapped | cudaHostAllocPortable);
             if (allocated == cudaSuccess) {
@@ -4183,7 +4252,7 @@
     complement_pin_limit_ = pinned_ok ? bytes : partial_pin;
     complement_registered_ = !pinned_ok && partial_pin > 0;
     // a paced registration that covers the whole arena is as good as a cudaHostAlloc'd one
-    complement_partial_ = complement_registered_ && !(paced && partial_pin >= bytes);
+    complement_partial_ = complement_registered_ && !((paced || registered_whole) && partial_pin >= bytes);
     complement_locked_ = locked;
     complement_lock_off_ = lock_off;
     complement_lent_slots_ = lend ? n_slots - keep_from : budget_lent;   // a budget keeps its own tail of the region
```

## Risks, and upstream

Risks:

- **Memory safety.** The pages come from ordinary page faults, which can reclaim the page cache (the #1250 problem
  was that `cudaHostAlloc` cannot), and the resident headroom check before them is unchanged. If the machine still
  runs out, the result is the kernel's OOM killer during the touch, where `cudaHostAlloc` would have failed cleanly.
  The paced path (`STRATA_PIN_GUARD`, NUMA) is unchanged and still taken when it applies.
- **Device pointer ≠ host pointer.** Under WSL, registered memory's device alias differs from its address. Strata
  reads the complement on the GPU only through `complement_device_` (`cudaHostGetDevicePointer`), and its paced path
  already makes such arenas, so this is not new. Every start above served correctly through it, including the
  zero-copy PCIe reads (3-8% of routed experts).
- **One registration only.** Splitting it would break a copy that spans two registrations (`invalid argument`),
  and from several threads the aliases are not contiguous. The patch keeps one.
- **Decode modes.** Not caused by this patch as far as 26 starts can tell, but it is noisy enough to hide a
  difference of under about 10%. A longer A/B (10+ starts each, `--pcie-frac` fixed) would settle it. THP stays off
  because of 9 slow starts out of 10.
- **8 touch threads on every core** briefly compete with whatever else runs. At this point in a start, the pool
  workers are idle.
- Only tested on this machine: WSL 2 (kernel 5.15.167.4), RTX 5060 Ti 16 GB, 47 GB VM, CUDA 13.0 runtime,
  free page reporting on. Not tested: native Linux, Windows, HIP, a second GPU, the RAM-budget and partial-pin paths
  (they are untouched).

Upstream: suitable as an **opt-in**, which is what Strata's CONTRIBUTING asks of a new feature (the default path is
byte-identical when the variable is unset). Two separate findings are worth reporting there:

1. Under WSL 2, `cudaHostAlloc` of a large mapped arena runs at 0.3-0.8 s/GiB. Faulting the pages in on 8 threads
   and one `cudaHostRegister` runs at 0.15-0.25 s/GiB. This makes a default change for WSL plausible, but that needs
   their own measurements on other machines.
2. Threads started from the host thread inherit its `--host-core` affinity. Any start-up work spread over threads
   (the complement copy's 6 workers too) runs on one core. Widening the copy workers' affinity might also shorten
   the copy whenever it is CPU-bound rather than drive-bound. Not measured here.
