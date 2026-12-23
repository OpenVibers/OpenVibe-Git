-- phase: expand
-- Forge CI: where a run ran (2026-12-23): the sandbox engine and image, the sha256 of each lockfile as cloned and, when
-- the runner probes it, the OS, Node, ffmpeg and Chrome inside the sandbox, as JSON the service cleaned. Runs made before
-- this, and runners of the previous release, leave it NULL: the page says it was not recorded.
ALTER TABLE git_ci_runs ADD COLUMN environment text;
