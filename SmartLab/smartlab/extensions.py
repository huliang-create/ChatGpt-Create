"""In-memory mock of scoped provider results; no network or actual integrations."""
import secrets
import threading
import time
from .core import Fault

class MockProvider:
    def __init__(self, clock=time.monotonic):
        self.clock=clock
        self._lock=threading.Lock()
        self._tickets={}
        self._attempts={}
        self._events={}
        self._latest={}

    def issue(self, lesson, student, task, provider):
        if provider not in ("scratch-demo","board-demo"):
            raise Fault(403,"provider_not_allowed")
        with self._lock:
            ticket=secrets.token_urlsafe(24)
            self._tickets[ticket]=(lesson,student,task,provider,self.clock()+60)
            return ticket

    def redeem(self, ticket, provider):
        with self._lock:
            scope=self._tickets.get(ticket)
            if not scope or scope[3]!=provider or scope[4]<=self.clock():
                raise Fault(403,"ticket_invalid")
            del self._tickets[ticket]
            attempt=secrets.token_urlsafe(24)
            self._attempts[attempt]=(scope[:4],self.clock()+300)
            return attempt

    def event(self, attempt, provider, event_id, revision, status):
        if type(revision) is not int or revision<1 or status not in ("saved","complete") or not event_id:
            raise Fault(422,"invalid_event")
        with self._lock:
            binding=self._attempts.get(attempt)
            if not binding or binding[0][3]!=provider or binding[1]<=self.clock():
                raise Fault(403,"attempt_invalid")
            scope=binding[0]
            key=(provider,event_id)
            payload=(attempt,revision,status)
            if key in self._events:
                if self._events[key][0]!=payload:
                    raise Fault(409,"event_conflict")
                return dict(self._events[key][1])
            if revision<=self._latest.get(scope,0):
                raise Fault(409,"stale_revision")
            result={"event_id":event_id,"revision":revision,"status":status}
            self._events[key]=(payload,result)
            self._latest[scope]=revision
            return dict(result)

    def revoke_lesson(self, lesson):
        with self._lock:
            self._tickets={k:v for k,v in self._tickets.items() if v[0]!=lesson}
            self._attempts={k:v for k,v in self._attempts.items() if v[0][0]!=lesson}
