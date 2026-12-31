import unittest
from smartlab.core import Fault
from smartlab.extensions import MockProvider
from smartlab.workflow import submission_hint

class WorkflowTests(unittest.TestCase):
    def test_no_false_success(self):
        self.assertEqual(submission_hint()[0],"ready")
        self.assertEqual(submission_hint(receipt_verified=True)[0],"submitted")
        self.assertEqual(submission_hint(receipt_verified=True,online=False)[0],"pending")
        self.assertEqual(submission_hint(stable=False)[0],"waiting_save")
        self.assertEqual(submission_hint(actual_format=False)[0],"wrong_format")
        self.assertEqual(submission_hint(has_required=False)[0],"missing")
        self.assertEqual(submission_hint(valid_name=False)[0],"wrong_name")
    def test_provider_scoped_ticket_replay(self):
        p=MockProvider()
        t=p.issue("L1","S01","T1","scratch-demo")
        with self.assertRaises(Fault): p.redeem(t,"board-demo")
        attempt=p.redeem(t,"scratch-demo")
        with self.assertRaises(Fault): p.redeem(t,"scratch-demo")
        with self.assertRaises(Fault): p.event(attempt,"board-demo","e",1,"saved")
        r=p.event(attempt,"scratch-demo","e",2,"complete")
        self.assertEqual(r,p.event(attempt,"scratch-demo","e",2,"complete"))
        with self.assertRaises(Fault): p.event(attempt,"scratch-demo","e",3,"complete")
        with self.assertRaises(Fault): p.event(attempt,"scratch-demo","e2",1,"saved")
        p.revoke_lesson("L1")
        with self.assertRaises(Fault): p.event(attempt,"scratch-demo","e3",3,"complete")
    def test_ticket_expires(self):
        now=[0]
        p=MockProvider(clock=lambda: now[0])
        t=p.issue("L1","S01","T1","scratch-demo")
        now[0]=61
        with self.assertRaises(Fault): p.redeem(t,"scratch-demo")
