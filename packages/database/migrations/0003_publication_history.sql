-- Old inactive generations may be failed uploads. Only the active snapshot
-- is known to have been published before this journal existed.
CREATE TABLE corpus_publications (
    revision INTEGER PRIMARY KEY,
    generation_id TEXT REFERENCES generations(id),
    published_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO corpus_publications(generation_id)
SELECT generation_id FROM active_generation WHERE singleton = 1;

CREATE TRIGGER record_initial_publication AFTER INSERT ON active_generation
BEGIN
    INSERT INTO corpus_publications(generation_id) VALUES(NEW.generation_id);
END;

CREATE TRIGGER record_publication AFTER UPDATE OF generation_id ON active_generation
BEGIN
    INSERT INTO corpus_publications(generation_id) VALUES(NEW.generation_id);
END;

CREATE TRIGGER record_empty_publication AFTER DELETE ON active_generation
BEGIN
    INSERT INTO corpus_publications(generation_id) VALUES(NULL);
END;
