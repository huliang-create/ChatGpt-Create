"""Loopback-only synthetic HTTP API. Never deploy on a school network."""
import argparse
import base64
import binascii
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from .core import Fault, Lab, MAX_BYTES

class Server(ThreadingHTTPServer):
    request_queue_size=64
    daemon_threads=True
    def __init__(self, lab, port=0):
        self.lab=lab
        super().__init__(("127.0.0.1",port),Handler)

class Handler(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(10)
    def log_message(self, *args):
        pass
    def reply(self, status, value):
        body=json.dumps(value,ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type","application/json; charset=utf-8")
        self.send_header("Content-Length",str(len(body)))
        self.send_header("Cache-Control","no-store")
        self.end_headers()
        self.wfile.write(body)
    def do_GET(self):
        if self.path=="/health":
            self.reply(200,{"status":"ok","mode":"synthetic_only"})
        else:
            self.reply(404,{"error":"not_found"})
    def do_POST(self):
        lab=self.server.lab
        token=self.headers.get("Authorization","").removeprefix("Bearer ")
        try:
            size=int(self.headers.get("Content-Length","0"))
            if not 0<size<=2*MAX_BYTES:
                raise Fault(413,"invalid_body_size")
            body=json.loads(self.rfile.read(size))
            if not isinstance(body,dict):
                raise Fault(400,"invalid_body")
            if self.path=="/v1/demo/lessons":
                result=lab.open_lesson(token)
            elif self.path=="/v1/demo/signin":
                result=lab.signin(body["device"],token,body["lesson"],body["student"])
            elif self.path=="/v1/demo/submissions":
                result=lab.submit(token,body["task"],body["request_id"],body["filename"],base64.b64decode(body["content"],validate=True),body["kind"])
            elif self.path=="/v1/demo/progress":
                result=lab.progress(token,body["lesson"])
            elif self.path=="/v1/demo/cleanup-preview":
                result=lab.cleanup_preview(token,body["receipt"],body["digest"])
            else:
                raise Fault(404,"not_found")
            self.reply(200,result)
        except Fault as e:
            self.reply(e.status,{"error":e.code})
        except (ValueError,TypeError,KeyError,binascii.Error):
            self.reply(400,{"error":"invalid_body"})

def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--port",type=int,default=8765)
    p.add_argument("--db",default=":memory:")
    args=p.parse_args()
    lab=Lab(args.db)
    with Server(lab,args.port) as server:
        print(json.dumps({"url":f"http://127.0.0.1:{server.server_port}","teacher":lab.teacher,"devices":lab.devices},indent=2),flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            lab.close()

if __name__=="__main__":
    main()
