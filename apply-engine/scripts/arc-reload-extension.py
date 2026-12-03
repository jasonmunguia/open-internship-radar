"""Reload the Internship Apply Engine in Arc and PROVE the running worker executes the new code.

Usage: python3 scripts/arc-reload-extension.py [marker]
The marker defaults to a string present in the current page-driver.js; pass any string that
only exists in the code you just changed. Requires Arc CDP on port 9223.
"""
import asyncio, json, urllib.request, websockets, sys
def sw():
    ts=[t for t in json.load(urllib.request.urlopen("http://127.0.0.1:9223/json/list")) if t["type"]=="service_worker" and "plncgbpf" in t["url"]]
    return ts[0] if ts else None
async def wake():
    B=json.load(urllib.request.urlopen("http://127.0.0.1:9223/json/version"))["webSocketDebuggerUrl"]
    async with websockets.connect(B, max_size=None) as ws:
        await ws.send(json.dumps({"id":1,"method":"Target.createTarget","params":{"url":"chrome-extension://plncgbpfapeckcgldpmjbbbpjfnhfifg/popup.html","background":True}}))
        r=json.loads(await ws.recv()); await asyncio.sleep(2.5)
        await ws.send(json.dumps({"id":2,"method":"Target.closeTarget","params":{"targetId":r["result"]["targetId"]}})); await ws.recv()

async def running_has(marker):
    if not sw(): await wake()
    t=sw()
    if not t: return "no worker"
    async with websockets.connect(t["webSocketDebuggerUrl"], max_size=None) as ws:
        await ws.send(json.dumps({"id":1,"method":"Debugger.enable"})); ids={}
        try:
            while True:
                m=json.loads(await asyncio.wait_for(ws.recv(),2))
                if m.get("method")=="Debugger.scriptParsed": ids[m["params"]["url"].split("/")[-1]]=m["params"]["scriptId"]
        except asyncio.TimeoutError: pass
        found=False
        for n,(name,sid) in enumerate(ids.items(), start=10):
            await ws.send(json.dumps({"id":n,"method":"Debugger.getScriptSource","params":{"scriptId":sid}}))
            while True:
                m=json.loads(await ws.recv())
                if m.get("id")==n:
                    if marker in m["result"]["scriptSource"]: found=True
                    break
        return found
async def sw_eval(expr):
    t=sw()
    async with websockets.connect(t["webSocketDebuggerUrl"], max_size=None) as ws:
        await ws.send(json.dumps({"id":1,"method":"Runtime.evaluate","params":{"expression":expr,"awaitPromise":True,"returnByValue":True}}))
        while True:
            m=json.loads(await ws.recv())
            if m.get("id")==1: return m.get("result")
async def main():
    marker = sys.argv[1] if len(sys.argv) > 1 else "tabSettled"
    print("before:", await running_has(marker))
    if not sw(): await wake()
    try: print("reload from worker:", (await sw_eval("chrome.runtime.reload(), 'sent'")) and "sent")
    except Exception as e: print("reload err", e)
    await asyncio.sleep(4)
    print("running worker has new code:", await running_has(marker))
    if (await running_has(marker)) is not True:
        B=json.load(urllib.request.urlopen("http://127.0.0.1:9223/json/version"))["webSocketDebuggerUrl"]
        async with websockets.connect(B, max_size=None) as ws:
            t=sw()
            if t:
                await ws.send(json.dumps({"id":1,"method":"Target.closeTarget","params":{"targetId":t["id"]}}))
                print("closeTarget:", json.loads(await ws.recv()).get("result"))
            await asyncio.sleep(2)
            await ws.send(json.dumps({"id":2,"method":"Target.createTarget","params":{"url":"chrome-extension://plncgbpfapeckcgldpmjbbbpjfnhfifg/popup.html","background":True}}))
            r=json.loads(await ws.recv()); await asyncio.sleep(3)
            await ws.send(json.dumps({"id":3,"method":"Target.closeTarget","params":{"targetId":r["result"]["targetId"]}})); await ws.recv()
        print("after closeTarget + wake:", await running_has(marker))
asyncio.run(main())
