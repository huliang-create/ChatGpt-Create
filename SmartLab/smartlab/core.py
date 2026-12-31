"""Synthetic classroom reference model. No Windows control or file deletion."""
import hashlib
import pathlib
import secrets
import sqlite3
import threading
import uuid

SCHEMA = pathlib.Path(__file__).with_name("schema.sql").read_text(encoding="utf-8")
MAX_BYTES = 1024 * 1024

class Fault(Exception):
    def __init__(self, status, code):
        self.status, self.code = status, code
        super().__init__(code)

class Lab:
    def __init__(self, path=":memory:", quota=8*MAX_BYTES):
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA)
        self.lock = threading.RLock()
        self.quota = quota
        # Only synthetic identities; tokens rotated on restart.
        self.teacher = secrets.token_urlsafe(32)
        self.devices = {f"D{i:02}": secrets.token_urlsafe(24) for i in range(1,49)}
        with self.db:
            self.db.execute("UPDATE sessions SET active=0")
            self.db.execute("UPDATE lessons SET active=0")
            self.db.executemany("INSERT OR IGNORE INTO students VALUES (?,?)",
                                [(f"S{i:02}", "DEMO") for i in range(1,49)])

    def require_teacher(self, token):
        if not secrets.compare_digest(token, self.teacher):
            raise Fault(403, "teacher_required")

    def open_lesson(self, token):
        self.require_teacher(token)
        with self.lock, self.db:
            self.db.execute("UPDATE sessions SET active=0")
            self.db.execute("UPDATE lessons SET active=0")
            lesson = uuid.uuid4().hex
            self.db.execute("INSERT INTO lessons VALUES (?,1)", (lesson,))
            self.db.execute("INSERT INTO tasks VALUES (?,?,?)", (lesson, "T1", ".txt"))
            return {"lesson": lesson, "task": "T1"}

    def signin(self, device, token, lesson, student):
        if device not in self.devices or not secrets.compare_digest(self.devices[device], token):
            raise Fault(403, "device_required")
        with self.lock, self.db:
            if not self.db.execute("SELECT 1 FROM lessons WHERE id=? AND active=1",(lesson,)).fetchone():
                raise Fault(409,"lesson_closed")
            if student != "S"+device[1:]:
                raise Fault(403,"seat_mismatch")
            if self.db.execute("SELECT 1 FROM sessions WHERE active=1 AND (student=? OR device=?)",(student,device)).fetchone():
                raise Fault(409,"seat_or_student_in_use")
            session = secrets.token_urlsafe(32)
            self.db.execute("INSERT INTO sessions VALUES (?,?,?,?,1)",(hashlib.sha256(session.encode()).hexdigest(),lesson,student,device))
            return {"session":session}

    def _session(self, token):
        row = self.db.execute("SELECT * FROM sessions WHERE token_hash=? AND active=1",(hashlib.sha256(token.encode()).hexdigest(),)).fetchone()
        if row is None:
            raise Fault(403,"session_invalid")
        return row

    def submit(self, token, task, request_id, filename, data, kind):
        if not isinstance(data, bytes) or not 0 < len(data) <= MAX_BYTES:
            raise Fault(422,"invalid_size")
        if (not isinstance(filename,str) or len(filename)>120 or any(c in filename for c in '/\\:\x00') or
            filename in (".","..") or not filename.lower().endswith(".txt")):
            raise Fault(422,"choose_txt_file")
        try:
            data.decode("utf-8")
        except UnicodeError:
            raise Fault(422,"invalid_text") from None
        if kind not in ("draft","formal") or not isinstance(request_id,str) or not 1<=len(request_id)<=100:
            raise Fault(422,"invalid_request")
        digest=hashlib.sha256(data).hexdigest()
        with self.lock, self.db:
            s=self._session(token)
            if not self.db.execute("SELECT 1 FROM tasks WHERE lesson=? AND id=?",(s["lesson"],task)).fetchone():
                raise Fault(404,"task_not_found")
            scope=(s["lesson"],s["student"],task)
            old=self.db.execute("SELECT * FROM artifacts WHERE lesson=? AND student=? AND task=? AND request_id=?",(*scope,request_id)).fetchone()
            if old:
                if (old["digest"],old["kind"],old["filename"])!=(digest,kind,filename):
                    raise Fault(409,"idempotency_conflict")
                return self._receipt(old)
            used=self.db.execute("SELECT COALESCE(SUM(length(content)),0) FROM artifacts WHERE student=?",(s["student"],)).fetchone()[0]
            if used+len(data)>self.quota:
                raise Fault(409,"quota_exceeded_original_preserved")
            revision=self.db.execute("SELECT COALESCE(MAX(revision),0)+1 FROM artifacts WHERE lesson=? AND student=? AND task=? AND kind=?",(*scope,kind)).fetchone()[0]
            rid=uuid.uuid4().hex
            self.db.execute("INSERT INTO artifacts VALUES (?,?,?,?,?,?,?,?,?,?,?)",(rid,*scope,request_id,kind,filename,digest,revision,data,len(data)))
            row=self.db.execute("SELECT * FROM artifacts WHERE id=?",(rid,)).fetchone()
            return self._receipt(row)

    @staticmethod
    def _receipt(row):
        return {k:row[k] for k in ("id","lesson","task","kind","digest","revision","size")}

    def progress(self, token, lesson):
        self.require_teacher(token)
        with self.lock:
            return [dict(r) for r in self.db.execute("SELECT student, task, kind, MAX(revision) AS revision FROM artifacts WHERE lesson=? GROUP BY student,task,kind ORDER BY student,kind",(lesson,))]

    def cleanup_preview(self, token, receipt, current_digest):
        self.require_teacher(token)
        with self.lock:
            row=self.db.execute("SELECT digest,content FROM artifacts WHERE id=?",(receipt,)).fetchone()
            verified=bool(row and current_digest==row["digest"]==hashlib.sha256(row["content"]).hexdigest())
            # No deletion is implemented. Even a verified server copy is not an independent backup.
            return {"verified_server_copy":verified,"delete_allowed":False}

    def close(self):
        with self.lock:
            self.db.close()
