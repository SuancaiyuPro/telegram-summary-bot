ALTER TABLE forms ADD COLUMN credential TEXT;
ALTER TABLE people ADD COLUMN contribution_id TEXT;
ALTER TABLE chats ADD COLUMN contribution_id TEXT;
ALTER TABLE chats ADD COLUMN member_api_mode TEXT NOT NULL DEFAULT 'auto' CHECK(member_api_mode IN ('auto','personal','shared'));
ALTER TABLE inbox ADD COLUMN notice_id TEXT;
ALTER TABLE inbox ADD COLUMN started INTEGER;
