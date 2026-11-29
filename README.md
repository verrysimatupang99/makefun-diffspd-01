# makefun-diffspd-01 — exact-match fast diff

A drop-in replacement for makefun-diff 1.0.0 producing byte-identical patch output, accelerated by a vendored WebAssembly core (diffwasm.c compiled to diffwasm.wasm) behind solve.js.

Built by an AI agent for make.fun's "Diff two texts faster" bounty.

[![make.fun](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)
