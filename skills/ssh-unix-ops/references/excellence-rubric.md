# High-Risk Remote Operations Checklist

Before mutating production, shared, or security-sensitive remote state over SSH:

1. **Preflight & scope:** Confirm target host identity (`doctor --json`), OS/filesystem boundaries (especially WSL2 `/mnt/c` vs `/home`), and explicit user authorization.
2. **Rollback ready:** Create a verified same-host `backup` (or off-host `download`) and record its exact restore command before writing.
3. **Path-as-data mutation:** Use `write` / `replace` / `upload` rather than nested `ssh "..."` quoting; redirect stdin-reading commands inside `exec` scripts from `/dev/null`.
4. **Immediate verification:** Check the mutated file (`read` / `diff` / `sha256`), permissions/ownership, and service-native health before reporting completion; halt further writes if verification fails.
