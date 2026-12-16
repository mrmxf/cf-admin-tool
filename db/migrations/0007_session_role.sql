--  Copyright (c)2017-2026  Mr MXF   info@mrmxf.com
--  BSD-3-Clause License           https://opensource.org/license/bsd-3-clause/
--
-- Members (config.members, cf-admin-tool >= 0.11.0): a session is an admin's or
-- a member's, and auth.js getSession honours a row only for its own role. Every
-- session that existed before this migration was an admin's.
ALTER TABLE sessions ADD COLUMN role TEXT NOT NULL DEFAULT 'admin';
