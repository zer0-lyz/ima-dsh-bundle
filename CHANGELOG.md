# Changelog

## 0.4.5

- Support short opaque OpenAPI IDs only after official discovery, exact own/shared library fallback to the documented addable list, media_type 99 / folder_ folder navigation, and authenticated preview with transient navigation restoration. Respect subscription restrictions independently of title/directory access; a title-only hit is not body evidence.

- Add bounded same-library multi-case refinement: maximum three distinct queries per search ID; separate query/citation namespaces retained in the sidebar; deduplicate by evidence-supported events, not media/citation count. After an original-file restriction is known, further RAG queries skip original-file requests. Refine recall with precise organization names, action phrases, candidate-title leads, and explicit false-positive exclusions. Detect shadowing legacy disk skills and safely sync exact known package versions, including Windows CRLF-only variants, with raw local backup; do not override custom skills.

- Fix narrow sidebar overflow: constrain every knowledge-list flex container to the available width; keep selection checkboxes visible and ellipsize long titles instead of expanding the panel.

- Add native Files and Sources tabs: explicitly confirmed official directory, folder browsing, paginated keyword matches and excerpts, authenticated preview/open-in-IMA actions. Questions from the native skill use a conversation-scoped citation cache; each card shows real citation ID, excerpt, page, and permission state. No automatic retry of restricted original files; browsing never modifies the saved chat scope.

- Preserve actual numbered RAG citations across incremental events using index-ref IDs (not repeated display labels). Keep multiple excerpts per document/ID, detect missing, conflicting, unindexed and unavailable evidence, return cited references within a bounded output. Strict mode omits unsubstantiated upstream drafts when citation coverage is incomplete.
- Expose active bridge build/version and warn desktop users when stale MCP process needs independent reload. Official OpenAPI document search and directory browsing added; 220030 restricts original download and stops automatic retry. RAG excerpts and original-file permissions remain distinct.

- Compact adaptive IMA panel: theme-native icons, inline version/state, search, category/selected filters, collapsible groups, bounded rendering, separate setup view and clear per-conversation selection.
- Validate selections against a current connector catalog, retain connector provenance, fail closed on stale/legacy selections and explicit invalid write targets. Only unambiguous exact-title OpenAPI candidates are returned; writes require a confirmed ID.
- SSE parser handles split UTF-8, multiline/EOF events, explicit completion, errors, and avoids duplicated message content. Bounded event/body sizes, cancellable MCP requests, per-request network deadlines and single-flight token refresh.
- Enrich only returned citation entries, reuse duplicate media metadata, cap concurrent workers and preview downloads; do not expose authorization headers. Stream file upload with a local 200 MiB guard and failure-stage diagnostics.
- Optional connector management dependency: keep the panel and visible-tool status available in Web profiles without the connector-management service.
- Short-lived catalog coalescing/cache, origin and JSON-body validation, strict IMA login origin, serialized draft updates and no silently truncated secrets. Mac/Windows Node 20/22 CI configuration and regression tests.

Mac DSH release acceptance covers actual authorized directory browsing, keyword queries, web preview, subscription access boundaries, and citation integrity. IMA upstream recall, fully authorized binary file rendering and live file upload are limited or not covered; do not infer these capabilities from a successful test.

## 0.4.4

- Respect the active `DSH_HOME` for IMA knowledge-base selections and setup drafts. Keep the explicit `IMA_GUIDE_STATE_DIR` override and preserve default-home behavior. Never silently read or migrate another home's records.
- Write selection files with private POSIX modes, matching setup drafts.
- Add isolation regression tests and an actual tarball verification gate, including module references, syntax, mock plugin registration and no-credentials MCP handshake.
- Prepare identical npm, versioned GitHub and fixed-name market artifacts; document release verification and market migration. No change to authentication or knowledge-base retrieval behavior.
