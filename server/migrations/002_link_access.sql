-- What someone who has the link (and isn't the owner) may do.
ALTER TABLE documents
  ADD COLUMN link_access text NOT NULL DEFAULT 'edit' CHECK (link_access IN ('edit', 'view'));
