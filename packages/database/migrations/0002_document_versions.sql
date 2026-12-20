-- Existing vectors stay in their original namespace. Later snapshots can reuse it.
ALTER TABLE generations ADD COLUMN vector_namespace TEXT;
CREATE INDEX chunks_by_document ON chunks(generation_id, document_path);

-- One immutable manifest per publication. Multiple manifests may point at the
-- same version of a document, without copying its passages or its vectors.
CREATE TABLE generation_documents (
    generation_id TEXT NOT NULL REFERENCES generations(id),
    document_path TEXT NOT NULL,
    source_generation_id TEXT NOT NULL REFERENCES generations(id),
    PRIMARY KEY (generation_id, document_path)
);

INSERT INTO generation_documents(generation_id, document_path, source_generation_id)
SELECT DISTINCT generation_id, document_path, generation_id FROM chunks;

CREATE VIEW active_chunks AS
SELECT c.* FROM active_generation a
JOIN generation_documents d ON d.generation_id = a.generation_id
JOIN chunks c ON c.generation_id = d.source_generation_id AND c.document_path = d.document_path
WHERE a.singleton = 1;

-- Only derived vectors are disposable. Enqueue them in the same statement
-- that changes visibility. A failed cleanup cannot lose the list of IDs.
CREATE TABLE pending_vector_deletions (
    vector_id TEXT PRIMARY KEY NOT NULL REFERENCES chunks(vector_id)
);

CREATE TRIGGER retire_replaced_vectors AFTER UPDATE OF generation_id ON active_generation
BEGIN
    INSERT INTO pending_vector_deletions(vector_id)
    SELECT c.vector_id FROM generation_documents old_doc
    JOIN chunks c ON c.generation_id = old_doc.source_generation_id AND c.document_path = old_doc.document_path
    WHERE old_doc.generation_id = OLD.generation_id AND NOT EXISTS (
        SELECT 1 FROM generation_documents kept
        WHERE kept.generation_id = NEW.generation_id AND kept.document_path = old_doc.document_path
          AND kept.source_generation_id = old_doc.source_generation_id
    );
END;

CREATE TRIGGER retire_last_vectors AFTER DELETE ON active_generation
BEGIN
    INSERT INTO pending_vector_deletions(vector_id)
    SELECT c.vector_id FROM generation_documents d
    JOIN chunks c ON c.generation_id = d.source_generation_id AND c.document_path = d.document_path
    WHERE d.generation_id = OLD.generation_id;
END;
