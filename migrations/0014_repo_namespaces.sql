-- phase: expand
-- Clone and package URLs are durable Git namespaces, not additional Network usernames.
CREATE TABLE git_repo_namespaces (
    slug text PRIMARY KEY,
    owner_subject text,
    system_only boolean NOT NULL DEFAULT false,
    CHECK (NOT system_only OR owner_subject IS NULL)
);
-- Never choose an owner for ambiguous legacy data. Repository permissions remain on the existing rows.
INSERT INTO git_repo_namespaces (slug, owner_subject, system_only)
SELECT owner_username,
       CASE WHEN count(*) = count(owner_subject) AND count(DISTINCT owner_subject) = 1 THEN min(owner_subject) END,
       count(owner_subject) = 0 AND bool_and(official)
FROM git_repos GROUP BY owner_username;
