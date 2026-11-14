# Changelog

## Unreleased

- **Nothing a stage starts outlives it.** Every command of a stage carries `REVIEWBOT_PROCESS=<slot>:<run>:<stage>`; when the stage ends (passed, failed, timed out or cancelled) ReviewBot stops every process with that tag, and at the end of the run whatever the run left. Before, a server started in a session of its own (Playwright's `webServer`) escaped the kill of the stage's process group: cancelled e2e shards left `next start` running for hours at full CPU, and the next run in the slot failed with `EADDRINUSE`.
- **The tags are read as the process's own user.** In the container root has no `CAP_SYS_PTRACE`, and without it the kernel hides `runner`'s `/proc/<pid>/environ` and `/proc/<pid>/fd` even from root: the tags were never seen, so the servers of cancelled shards still survived and the port check could not name the holder. ReviewBot now reads them through a short process started as that user (`runner` or `reviewer`, never root) and parses its output as data.
- **Leftovers are cleaned up at run start and at startup.** A run first stops what an earlier run in its slot left running; ReviewBot's start stops every process of `runner` and `reviewer`. Each stop is logged.
- **Slot ports are checked before the first stage.** A port still in use by a process that is not the run's ends the run with `error`, naming the port and the process.
- README: heavy runs and `maxParallelRuns` (CPU and memory are shared between parallel runs).
