# Changelog

Only releases that carried a documented change are listed here. Many versions
between 0.7.1 and 1.9.0 shipped without changelog entries; this file does not
reconstruct them, and the [GitHub Releases](https://github.com/ubugeeei-prod/corsa-bind/releases) page has the full list of
published versions.

## Unreleased

### Fixed

- `corsa-oxlint`'s `checker.getTypeAtLocation` (and `services.getTypeAtLocation`) returned the type of an optional chain's root object for `ChainExpression` nodes and optional calls: `holder.inner?.plain` and `holder.get?.()` both came back as `Holder` ([#560](https://github.com/ubugeeei-prod/corsa-bind/issues/560)). A `ChainExpression` now resolves through the expression it wraps, and calls and computed member accesses past a `?.` link resolve on the non-nullable callee or object and add the chain's `undefined` back, so both resolve to `Target | undefined`. A `?.` on a value that cannot be nullish adds nothing, a left side nullable through `null` alone still yields `undefined`, `any` and `unknown` absorb it, and `await f?.()` unwraps each promise member to `T | undefined`.
- the Node binaries and Rust builds from this workspace lock `serde_json` 1.0.157, past RUSTSEC-2026-0649, RUSTSEC-2026-0650 and RUSTSEC-2026-0659, and move off the yanked `serde` 1.0.229 and `pin-project-lite` 0.2.17.
- the client follows TypeScript development builds past the 7.1 beta (pin moved to upstream `main` at `68672025cc`). Those builds address projects by a numeric `handle` in every project-scoped request, so every typed call failed with `cannot unmarshal JSON string into Go project.Handle`; the client now learns each project's handle per snapshot and sends it in place of `ProjectResponse.id`, which stays the logical id on every runtime. Node handles became `<index>.<kind>.#<file id>.<path>` and requests only resolve `<index>.#<file id>`, so the client shortens them on send, and `NodeHandle::declaring_path` and `corsa-oxlint` no longer read `#<file id>.<path>` as the declaring path. `SymbolResponse.check_flags` and `SignatureResponse.flags`, now omitted when zero, decode as `0`. The TypeScript 7.1 beta, 7.0, and tsrs are unaffected.
- a binary named `tsrs` was reported as a `custom` runtime, so `describeCapabilities` said LSP was unavailable; it is now runtime kind `tsrs` with the same LSP capabilities as TypeScript's binary.

- published Node wrapper types now declare the 1.13.0 named methods `getSymbolsAtPositions`, `getAliasedSymbol`, `getImmediateAliasedSymbol`, and `getExportsOfModule`. The N-API binary already exposed them; `dist/index.d.mts` lagged because `ts/index.ts` was not updated.
- the JSON driver mirrored numeric handles into `objectId` for only 26 of the 33 upstream methods that read it, so `getReturnTypeOfSignature`, `getApparentType`, `getApparentPropertiesOfType`, `getNonNullableType`, `getReducedType`, `getConstraintOfTypeParameter`, and `getDefaultFromTypeParameter` silently returned `null` on stable TypeScript 7 runtimes. `isTypeAssignableTo`'s `source`/`target` handles are now numeric-encoded as well.
- `checker.getTypeAtLocation(callExpression)` resolved the touching token (the callee leaf) instead of the call result; call expressions now resolve through the callee's call signatures, `await` expressions unwrap the promise reference, and compound (`typeof A | typeof B`) constructor types keep their compound instance types through `new` expressions.
- 33 of the 59 native rules were authored against a checker-fact vocabulary the JS bridge never produced, leaving whole rule paths silent in production (only synthetic-fact unit tests exercised them). Every rule's documented facts are now wired through per-rule fact providers, and all 59 rules carry `RuleTester` valid/invalid suites that run against the real pinned binary.
- the orchestrator's `fleet()` had a check-then-insert race that could orphan freshly spawned worker processes, `prewarm()` could overshoot the replica target under concurrency, and the experimental Raft layer's configured `snapshot_threshold` never triggered compaction because `maybe_compact_log` was implemented but never called.
- `no-deprecated` no longer re-derives JSDoc deprecation by reading source files off disk and scanning for `@deprecated` markers; the bridge asks the checker's `getJsDocTags` and forwards the deprecation (and its reason) as facts.
- `no-base-to-string` no longer false-positives on functions and arrays of safe element types; array/tuple element types are inspected the way upstream's join-certainty walk does, and nominal types are judged by their checker-provided member lists.
- the Nix dev shell builds again: the `blacksmith` and `moonbit` latest-channel hashes had drifted, and `nix/vite-plus` pinned a lockfile for vite-plus 0.1.21 against a manifest asking for 0.2.9.

### Added

- The Rust client can now read unsaved TypeScript 7.1 edits through `ApiClient::current_language_server_snapshot` and `ProjectSession::from_language_server`. Refreshing the attached project preserves existing snapshot leases ([#572](https://github.com/ubugeeei-prod/corsa-bind/pull/572)).
- [tsrs](https://github.com/oxc-project/tsrs), the Rust port of the TypeScript 7 checker, is a supported runtime. [`docs/tsrs.md`](./docs/tsrs.md) covers installing it and pointing each binding at it. `corsa-oxlint` discovers it after `typescript` 7 and before `.cache/corsa`, and `parserOptions.corsa.runtime: "typescript" | "tsrs"` states a preference. CI runs the real-runtime regression, typecheck and dialect suites against it (`vp run -w test_tsrs_runtime`).
- `CorsaCommand::with_process_observer` and `ProcessObserver` keep the stderr and terminal state of spawned Corsa processes. An observed spawn records a `ProcessReceipt` per child: full stderr bytes, exit status, whether the shutdown deadline expired, whether a kill was attempted, and whether the child was reaped. Stderr custody never changes the shutdown result. Unobserved spawns behave as before, and `corsa_lsp` re-exports the types.

- `ApiClient::get_default_from_type_parameter` exposes the upstream checker default as an exact `TypeResponse`. It uses the same project-scoped type-property request and stable-runtime `objectId` adaptation as the existing constraint API; a missing default remains `None` without rendered-text or source parsing fallbacks.
- the client speaks the TypeScript 7.1 wire protocol, and keeps speaking the 7.0 one. Upstream reshaped its stdio API on `main` — `initialize` reports `caseSensitivity` instead of `useCaseSensitiveFileNames`, `updateSnapshot` derives from an explicit base snapshot next to a new `createSnapshot`, project compiler options and roots live under `parsedCommandLine`, symbols are references owned by a source file or a snapshot rather than bare ids, and filesystem callbacks answer with tagged `{ kind, value }` results — so every `typescript@next` build failed at the handshake with ``missing field `useCaseSensitiveFileNames` ``. The client now detects the dialect from the `initialize` response and adapts it underneath the existing API: `update_snapshot` still accumulates opened projects and reported file changes (the client keeps the latest snapshot as the base of the next one, asks the runtime to rebuild the programs a change dirtied, and carries the full project list forward), `ProjectResponse` still exposes `compiler_options` and `root_files`, `ManagedSnapshot` shares its handle with that base and releases it once neither needs it, `SymbolHandle` stays one opaque string per symbol that the client completes into a reference when it is sent back, and `ApiFileSystem` answers are encoded for the connected runtime. Adapting a response never issues a request, and a symbol another response only mentions resolves under the same rule on both dialects. `ApiClient::dialect()` reports which one a connection speaks, as the new `ApiDialect`. Every language binding gets this through the Rust core with no binding-side change. [`docs/corsa_upstream_dependency.md`](./docs/corsa_upstream_dependency.md#wire-dialects) documents what is and is not adapted.
- `tests/real_corsa_dialect.rs` states the dialect-independent contract once and runs it against the pinned build and, through the new `vp run -w test_released_runtime` task and CI step, against the `typescript` release installed from npm, so the adapter for the dialect consumers actually run is exercised on a real runtime and not only on the mock. `mock_corsa` gained a stateful emulation of the 7.1 dialect (`CORSA_MOCK_DIALECT=derived-snapshots`) that rejects what the real runtime rejects, which is what lets `tests/api_dialect.rs` cover the adaptation, down to the bytes on the wire, where no Corsa binary exists.
- `docs/architecture_charter.md` states the ownership boundary the project is
  built on — **own integration, not TypeScript semantics** — together with the
  rules that follow from it (stable API layer, snapshots wrap upstream, the
  process boundary stays, orchestration is the product, virtual projects stay
  ours, foreign ASTs ask for facts, opaque handles only, distributed
  orchestration out of scope, C ABI as the core with tiered language bindings)
  and the convergence rule: when upstream ships it, delete ours and wrap theirs.
  The README, docs index, project guide, support policy, production readiness,
  language bindings, and Oxlint guide are aligned with it, and single-machine
  pools plus repo-level sharding are documented as the scaling story.
- `ProjectSession::semantics()` returns `SemanticQuery`, the `corsa-bind`-owned
  semantic-fact vocabulary that stays stable across upstream endpoint churn:
  `symbol_at`, `type_at`, `types_at`, `type_of`, `types_of`, `declared_type_of`,
  `resolve_symbol`, `resolve_type`, `properties_of`, `property_of`,
  `signatures_of`, `return_type_of`, `is_assignable`, and `type_text`. Answers
  are opaque handles (`SymbolRef`, `TypeRef`) rather than mirrors of the
  checker's object graph, and `SEMANTIC_QUERY_VERSION` records the contract. The
  upstream-shaped `ApiClient` / `ProjectSession` methods are unchanged and remain
  the escape hatch for callers who want the full upstream payload.
- the orchestrator gains project lifecycle: `acquire_project` returns a
  `ProjectLease` pinned to one warm worker, `lease_for_project` exposes the same
  affinity for raw client leases, `project_affinity_count` and
  `release_project_affinity` manage the pin, and `shutdown_profile` drains a
  fleet. Pinning matters because the program graph belongs to a process — a
  round-robin lease rebuilds it on every worker the project lands on.
- full support for TypeScript content mappers. `--runExternalCode` was already forwarded, but everything downstream of that gate was opaque: a mapped file's `getSourceFile` payload arrived as bytes with no way to tell a mapper had produced it, and the checker's positions — which for such a file are positions in the mapper's virtual TypeScript — had no route back to the file the user edits. `EncodedSourceFile::decode` (also `EncodedPayload::decode_source_file` and `ApiClient::get_encoded_source_file`) reads the source-file level fields out of that payload: mapper identity, virtual filename, both texts, span map, diagnostic directives, supplemental outputs, and the canonical file a supplemental output belongs to. `SpanMap` ports upstream's `spanmap.go`/`spanMap.ts` mapping in full — verbatim/atom/alias segments, per-feature opt-outs, exact/atom/approximate/none fidelity, and the duplicate-group rules that keep an original range from projecting onto one span covering every copy. `ConfigResponse::raw` and `ConfigResponse::content_mappers()` expose the mappers a project declares. The Node binding mirrors all of it: `getEncodedSourceFile`, `decodeSourceFile`, `isContentMappedSourceFile`, `spanMapForSourceFile`, `contentMappersFromConfig`, the `CorsaSpanMap` class, and the `SpanMap.Kind`/`.Fidelity`/`.Feature` enums. [`docs/content_mappers.md`](./docs/content_mappers.md) documents the semantics.
- `corsa-oxlint` translates lint positions through the span map before every type and symbol lookup in a content-mapped file, so a mapper-owned file resolves the node the checker actually holds instead of whatever sits at that raw offset, and authored text the mapper never emitted resolves to no type rather than to a neighbouring one. Rules reach the mapping through `program.getContentMapping()` and `program.getContentMappers()`. Projects that declare no `contentMappers` issue no extra requests at all.
- the Node binding adds `batchCheckerRequests` / `batchCheckerRequestsAsync`
  for the upstream `batchRequests` primitive, and the
  `@corsa-bind/napi/orchestrator` entry point adds `resolveCheckerBatch` /
  `resolveCheckerBatchAsync` for project-scoped checker hot paths. The
  orchestrator helper coalesces repeated position queries, batches
  symbol-to-type fan-out via `getTypesOfSymbols`, and keeps follow-up relation
  primitives such as `getPropertyOfType`, `getTypeArguments`,
  `getConstraintOfType`, and `isTypeAssignableTo` in one transport round trip.
  The root `resolveCheckerBatch` exports remain as compatibility shims with a
  one-time runtime warning.
- the Node binding exposes named sync/async wrappers for project-scoped
  `getTypesAtPositions`, so batched type lookups no longer need untyped
  `callJson` strings. The handwritten wrapper interface is updated in the
  same change so published `dist/index.d.mts` keeps the names.
  `getPropertyOfType` and `isTypeAssignableTo`. These are thin checker
  relations; `getSignaturesOfType` stays on `callJson` because that path
  fills `parameterTypeTexts`.
- the Node binding exposes named sync/async wrappers for project-scoped
  `getSymbolsAtPositions`, `getAliasedSymbol`, and
  `getImmediateAliasedSymbol`, avoiding untyped `callJson` calls on common
  symbol-resolution hot paths. The same facade now exposes
  `getExportsOfModule` for checker-owned module export enumeration.
- full typescript-eslint option parity for the native rule set, including `ignoreVoid`/`ignoreIIFE`/`checkThenables`/`allowForKnownSafeCalls`/`allowForKnownSafePromises` (no-floating-promises), `allow`/`allowRethrowing`/`allowThrowingAny`/`allowThrowingUnknown` (only-throw-error), `checkUnknown`/`ignoredTypeNames` (no-base-to-string), `allow` lists for restrict-template-expressions, prefer-promise-reject-errors, and prefer-readonly-parameter-types (plus `treatMethodsAsReadonly`), `allowSingleElementEquality` with the `s[0] === "a"` detection family (prefer-string-starts-ends-with), and `defaultCaseCommentPattern` (switch-exhaustiveness-check). [`docs/typescript_eslint_parity.md`](./docs/typescript_eslint_parity.md) tracks the per-rule status.
- `no-floating-promises` and `only-throw-error` moved to the upstream message catalogs (`floating*`, `object`/`undef`); their previous local `unexpected` IDs no longer exist.
- the corsa-oxlint checker shim exposes `getJsDocTags` and `isTypeAssignableTo`, backed by the corresponding upstream endpoints with per-snapshot caching.
- `LintRuleRegistry::run_rule_owned`, `run_default_type_aware_rule_owned`, and the shared `default_type_aware_registry()` avoid rebuilding the 59-rule registry and deep-cloning the node on every bridge call; JSON-RPC envelopes classify via the new consuming `RawMessage::into_kind`.

### Changed

- the napi addon builds with the new `release-napi` cargo profile (`panic = "unwind"`): with the previous `panic = "abort"`, any Rust panic inside the addon aborted the host Node.js process instead of surfacing as a JS exception.
- native rule metas declare a permissive options schema so Oxlint accepts configured rule options end to end.
- the upstream pin moved to microsoft/TypeScript `0c8f63f745ec` (2026-08-25, past Content mappers round 2); the full real-Corsa validation matrix is green with no binding adaptations.
- the upstream pin moved again, to the TypeScript 7.1 beta at microsoft/TypeScript `3e9236361fa9` (2026-10-19): the snapshot API replacement, file-owned symbols, typed project ids and paths, the reworked callback filesystem, and the move to Go 1.27. The full real-Corsa validation matrix is green on it through the dialect adapter described above, and stays green on TypeScript 7.0.2.
- per-query overheads trimmed across the stack: optional responses decode in one pass (no intermediate `serde_json::Value`), the per-type-query `statSync` is throttled, cross-file source reads are memoized, and signature parameter symbols resolve through one batched `getTypesOfSymbols` call.

### Removed

- **Breaking (2.0):** distributed orchestration is gone. Deleted: the `experimental-distributed` cargo feature on `corsa_orchestrator`, `corsa`, and `corsa_node`; `DistributedApiOrchestrator`; the in-process Raft implementation (`RaftCluster`, `RaftClusterBuilder`, `RaftConfig`, `RaftRole`, `RaftMessage`, `RaftSnapshot`, `RaftStorage`, `RaftTransport`, `InMemoryStorage`, `FileStorage`, `ChannelTransport`, `InProcessTransport`, `HardState`, `PersistedLogEntry`); the replicated-state model (`ReplicatedState`, `ReplicatedCommand`, `ReplicatedSnapshot`, `ReplicatedCacheEntry`); the `CorsaDistributedOrchestrator` N-API class and its JS wrapper; and the `distributed_orchestrator` Rust and Node examples. About 3,400 lines of deleted files, with no replacement.

  Checker state has strong affinity to a repo and its project graph, so requests are not interchangeable across nodes and replicating snapshot state buys little. The supported scaling story is a well-tuned single-machine pool — `ApiOrchestrator::acquire_project` pins a project to one warm worker — with repo-level sharding above it. Keeping a consensus implementation alive "just in case" is exactly the sunk cost that [architecture_charter.md](docs/architecture_charter.md) rule 8 and the convergence rule exist to prevent. The layer was always behind a cargo feature and always outside the production support commitment.

  Fallout for consumers: `vp run -w test` no longer runs the two feature-combo cargo invocations, `vp run -w examples_rust_experimental` is gone, and `pnpm --dir examples run distributed-orchestrator` is gone.

- `corsa_core::fast` no longer re-exports `Bump`/`BumpString`, and the workspace no longer depends on `bumpalo`; `corsa_lsp` drops its unused `log` dependency; `corsa_orchestrator` no longer depends on `lsp-types` at all.
- default runtime discovery no longer looks for `@typescript/native-preview`. TypeScript 7 ships the same native binary through the same mechanism — `typescript` declares `@typescript/typescript-<platform>-<arch>` as an optional dependency and reads `lib/tsc` out of it, exactly as the preview channel did with `lib/tsgo` — so the preview lookup only ever won on machines with no TypeScript 7 installed. Resolution is now `typescript` 7 or newer, then `tsrs`, then `.cache/corsa` (the `tsrs` step is described in its own entry above). Consumers still on the preview package can point at it with `CORSA_EXECUTABLE`, `parserOptions.corsa.executable`, or `resolveFrom`. This supersedes the `@typescript/native-preview` discovery entries in 1.0.0-beta.2 and 1.6.0.

## 1.9.0 - 2026-08-18

1.8.0 was bumped on `main` but never tagged, so it was never published. Everything
below shipped in 1.9.0.

### Added

- `ApiClient` gained project-scoped variants for every relation endpoint that previously only had a project-less form: `get_type_parameters_of_type_in_project`, `get_outer_type_parameters_of_type_in_project`, `get_local_type_parameters_of_type_in_project`, `get_object_type_of_type_in_project`, `get_index_type_of_type_in_project`, `get_check_type_of_type_in_project`, `get_extends_type_of_type_in_project`, `get_base_type_of_type_in_project`, `get_parent_of_symbol_in_project`, `get_members_of_symbol_in_project`, `get_exports_of_symbol_in_project`, and `get_export_symbol_of_symbol_in_project`. Stable TypeScript 7 runtimes reject the project-less forms.
- `ApiClient::get_parameters_of_signature` and `ApiClient::get_this_parameter_of_signature` expose the upstream endpoints that resolve a signature's parameter symbol handles.
- `NodeHandle::declaring_path` reads the declaring file out of both node handle wire formats, including the compact stable-runtime form that `NodeHandle::parse` rejects.

### Fixed

- type relation requests that carry a type handle now always name the project that issued it, so `getTypesOfType` returns union members instead of throwing `empty project ID for type handle <n>` ([#440](https://github.com/ubugeeei-prod/corsa-bind/issues/440)). The same omission silently affected `getTargetOfType`, `getTypeParametersOfType`, `getOuterTypeParametersOfType`, `getLocalTypeParametersOfType`, `getObjectTypeOfType`, `getIndexTypeOfType`, `getCheckTypeOfType`, `getExtendsTypeOfType`, and `getBaseTypeOfType`, which are fixed with it.
- signature parameter symbols now come from the checker via `getParametersOfSignature` instead of being reconstructed by scanning the declaration out of the source file, so construct signatures of classes with an explicit constructor expose `parameterSymbols` on stable TypeScript 7 runtimes ([#441](https://github.com/ubugeeei-prod/corsa-bind/issues/441)). The old reconstruction only ever worked when the declaration handle carried source offsets, and silently produced nothing once stable runtimes moved to compact handles. `thisParameterSymbol` is resolved the same way, through `getThisParameterOfSignature`.
- type-handle requests now resolve in the project that issued the handle rather than the snapshot's first project, which matters once a snapshot spans several projects.

## 1.7.0 - 2026-08-10

### Fixed

- `corsa-oxlint` no longer treats a compact TypeScript 7 declaration handle as a source range, resolves type symbols in the project that owns the type handle, and ignores `class` text inside comments and string literals when recovering a declaration position.

## 1.6.0 - 2026-08-07

### Fixed

- type, signature, and symbol relation requests now mirror numeric handles into the `objectId` field that TypeScript 7 stable runtimes expect, so `getSymbolOfType`, `getBaseTypes` metadata, and `getImplementedTypesOfType` keep working for class types imported from other files ([#427](https://github.com/ubugeeei-prod/corsa-bind/issues/427)).
- `corsa-oxlint` recovers class-declaration positions for compact TypeScript 7 declaration handles instead of misreading node ids as source offsets, keeping same-named classes in different scopes distinct.
- the default runtime discovery now resolves the `@typescript/native-preview` platform executable (`lib/tsgo`, `tsgo.exe` on Windows) instead of the meta package's Node bin script, which Windows cannot spawn ([#428](https://github.com/ubugeeei-prod/corsa-bind/issues/428)).

## 1.3.0 - 2026-07-30

### Removed

- The `corsa-oxlint/stylistic` entrypoint, native stylistic lint engine, and stylistic benchmarks have moved to [`ubugeeei-prod/oxlint-plugins`](https://github.com/ubugeeei-prod/oxlint-plugins).

## 1.0.0-beta.5 - 2026-07-18

### Fixed

- `corsa-oxlint` now resolves nominal type symbols for interface and class property annotations.
- `corsa-oxlint` now returns direct and inherited implemented interfaces after symbol, base-type, and generic-argument traversal while accepting compact TypeScript 7 declaration handles.

## 1.0.0-beta.2 - 2026-07-13

### Fixed

- `corsa-oxlint` now discovers the native Corsa runtime shipped with TypeScript 7 or newer before falling back to `@typescript/native-preview`.

## 0.43.0 - 2026-06-08

### Added

- `corsa-oxlint` now exposes a `RuleContext<MessageId, Options>` type and generic `defineRule` wrapper for narrowing rule options and report message IDs.

## 0.42.0 - 2026-06-08

### Added

- `corsa-oxlint` now exposes per-node-type `ESTree.*` aliases from the root entrypoint.

### Fixed

- `corsa-oxlint` now reports a dependency-focused error when no default Corsa runtime executable can be found.
- constructor signature parameter symbol fallback now preserves non-ASCII parameter names.
- imported inherited constructor signatures with non-ASCII JSDoc retain resolvable parameter symbols.

## 0.7.1 - 2026-05-16

### Added

- production-oriented transport controls for request timeout, shutdown timeout, and bounded outbound queues
- bounded local orchestrator caches plus lightweight orchestrator stats
- an explicit guard around unstable upstream endpoints such as `printNode`
- cross-platform CI coverage for the main quality job
- package metadata, security guidance, and production-readiness documentation

### Changed

- `printNode` now requires explicit opt-in through `ApiSpawnConfig::with_allow_unstable_upstream_calls(true)`
- local worker orchestration now enforces configured resource limits instead of growing unbounded
- pinned Corsa upstream has been refreshed to the 2026-05-15 upstream main revision
- package publishing now requires tag refs for manual runs, and GitHub Release creation uses the release environment
