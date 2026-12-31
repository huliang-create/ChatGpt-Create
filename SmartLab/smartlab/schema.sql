PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS students(id TEXT PRIMARY KEY, class_id TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS lessons(id TEXT PRIMARY KEY, active INTEGER NOT NULL CHECK(active IN (0,1)));
CREATE UNIQUE INDEX IF NOT EXISTS one_active_lesson ON lessons(active) WHERE active=1;
CREATE TABLE IF NOT EXISTS tasks(lesson TEXT REFERENCES lessons(id), id TEXT NOT NULL, suffix TEXT NOT NULL, PRIMARY KEY(lesson,id));
CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, lesson TEXT NOT NULL REFERENCES lessons(id), student TEXT NOT NULL REFERENCES students(id), device TEXT NOT NULL, active INTEGER NOT NULL CHECK(active IN (0,1)));
CREATE UNIQUE INDEX IF NOT EXISTS active_student ON sessions(student) WHERE active=1;
CREATE UNIQUE INDEX IF NOT EXISTS active_device ON sessions(device) WHERE active=1;
CREATE TABLE IF NOT EXISTS artifacts(id TEXT PRIMARY KEY, lesson TEXT NOT NULL, student TEXT NOT NULL REFERENCES students(id), task TEXT NOT NULL, request_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('draft','formal')), filename TEXT NOT NULL, digest TEXT NOT NULL, revision INTEGER NOT NULL, content BLOB NOT NULL, size INTEGER NOT NULL CHECK(size=length(content)), FOREIGN KEY(lesson,task) REFERENCES tasks(lesson,id), UNIQUE(lesson,student,task,request_id), UNIQUE(lesson,student,task,kind,revision));
