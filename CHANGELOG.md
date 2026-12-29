# Changelog

## 0.4.4

- Respect the active `DSH_HOME` for IMA knowledge-base selections and setup drafts. Keep the explicit `IMA_GUIDE_STATE_DIR` override and preserve default-home behavior. Never silently read or migrate another home's records.
- Write selection files with private POSIX modes, matching setup drafts.
- Add isolation regression tests and an actual tarball verification gate, including module references, syntax, mock plugin registration and no-credentials MCP handshake.
- Prepare identical npm, versioned GitHub and fixed-name market artifacts; document release verification and market migration. No change to authentication or knowledge-base retrieval behavior.
