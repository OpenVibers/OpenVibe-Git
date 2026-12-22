-- phase: expand
-- Forge CI: a queued run somebody is waiting for goes first (2026-12-22). The queue is otherwise by age, so an approved
-- commit waited behind hundreds nobody had reviewed yet. `first_seq` is its place among the runs moved to the front: a
-- number from a sequence, because two moves can share a clock reading and a clock can step back. NULL is the ordinary
-- place, which is what the previous release writes and reads. `first_at` says when, for people.
CREATE SEQUENCE git_ci_first_seq;
ALTER TABLE git_ci_runs ADD COLUMN first_seq bigint;
ALTER TABLE git_ci_runs ADD COLUMN first_at timestamptz;
