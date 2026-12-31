import base64
import concurrent.futures
import json
import threading
import unittest
import urllib.request
from smartlab.core import Lab, Fault
from smartlab.server import Server
from smartlab.activity import classify

class LabTests(unittest.TestCase):
    def setUp(self):
        self.lab=Lab(quota=12)
        self.lesson=self.lab.open_lesson(self.lab.teacher)["lesson"]
        self.token=self.lab.signin("D01",self.lab.devices["D01"],self.lesson,"S01")["session"]
    def tearDown(self): self.lab.close()
    def put(self, req="r1", data=b"hello", kind="formal", filename="work.txt"):
        return self.lab.submit(self.token,"T1",req,filename,data,kind)
    def test_receipt_retry_conflict(self):
        first=self.put()
        self.assertEqual(first,self.put())
        with self.assertRaises(Fault): self.put(data=b"different")
        self.assertEqual(self.put("r2")["revision"],2)
    def test_draft_and_formal_separate(self):
        self.put(kind="draft")
        self.assertEqual(self.lab.progress(self.lab.teacher,self.lesson)[0]["kind"],"draft")
        self.assertEqual(self.put("r2")["revision"],1)
    def test_quota_and_cleanup_fail_closed(self):
        r=self.put()
        with self.assertRaises(Fault): self.put("r2",b"12345678")
        self.assertFalse(self.lab.cleanup_preview(self.lab.teacher,r["id"],r["digest"])["delete_allowed"])
        self.assertFalse(self.lab.cleanup_preview(self.lab.teacher,r["id"],"wrong")["verified_server_copy"])
    def test_unsafe_filename(self):
        for name in ("../x.txt","x.docx","x\\y.txt"):
            with self.subTest(name=name),self.assertRaises(Fault): self.put(filename=name)
    def test_wrong_identity_and_teacher(self):
        with self.assertRaises(Fault): self.lab.signin("D02",self.lab.devices["D02"],self.lesson,"S01")
        with self.assertRaises(Fault): self.lab.progress(self.token,self.lesson)
        with self.assertRaises(Fault): self.lab.signin("D01",self.lab.devices["D01"],self.lesson,"S01")
    def test_switch_revokes(self):
        self.lab.open_lesson(self.lab.teacher)
        with self.assertRaises(Fault): self.put()
    def test_activity(self):
        self.assertEqual(classify("quiet",False,100,0,0),"unavailable")
        self.assertEqual(classify("quiet",True,3,0,0),"review")
        self.assertEqual(classify("practice",True,80,0,0,typing_task=True),"disabled")
        self.assertEqual(classify("practice",True,12,4,0),"normal")

class HttpTests(unittest.TestCase):
    def test_48_synthetic_clients(self):
        lab=Lab()
        with Server(lab) as server:
            thread=threading.Thread(target=server.serve_forever,daemon=True)
            thread.start()
            url=f"http://127.0.0.1:{server.server_port}/v1/demo/"
            def post(path, token, data):
                req=urllib.request.Request(url+path,json.dumps(data).encode(),{"Authorization":"Bearer "+token,"Content-Type":"application/json"})
                with urllib.request.urlopen(req,timeout=15) as response:
                    return json.load(response)
            try:
                lesson=post("lessons",lab.teacher,{})["lesson"]
                def client(i):
                    dev=f"D{i:02}"
                    token=post("signin",lab.devices[dev],{"device":dev,"student":f"S{i:02}","lesson":lesson})["session"]
                    payload={"task":"T1","kind":"formal","filename":"work.txt","request_id":"once","content":base64.b64encode(f"synthetic {i}".encode()).decode()}
                    r=post("submissions",token,payload)
                    self.assertEqual(r,post("submissions",token,payload))
                    return r["id"]
                with concurrent.futures.ThreadPoolExecutor(max_workers=48) as pool:
                    receipts=list(pool.map(client,range(1,49)))
                self.assertEqual(len(set(receipts)),48)
                self.assertEqual(len(post("progress",lab.teacher,{"lesson":lesson})),48)
            finally:
                server.shutdown()
                thread.join()
                lab.close()
if __name__=="__main__": unittest.main()
