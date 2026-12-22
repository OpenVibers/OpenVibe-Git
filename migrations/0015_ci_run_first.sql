-- phase: expand
-- Forge CI: a queued run somebody is waiting for goes first (2026-12-22). The queue is otherwise by age, so an approved
-- commit waited behind hundreds nobody had reviewed yet. NULL is the ordinary place, which is what the previous release
-- writes and reads.
ALTER TABLE git_ci_runs ADD COLUMN first_at timestamptz;
