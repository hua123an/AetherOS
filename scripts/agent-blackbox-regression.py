#!/usr/bin/env python3
"""Real daemon IPC + deterministic loopback SSE provider. No user data or external API."""
import argparse, shlex, datetime, concurrent.futures, http.server, json, os, pathlib, re, signal, socket, statistics, subprocess, tempfile, threading, time, traceback

ap = argparse.ArgumentParser(description=__doc__, epilog="Pressure: OPENPI_TEST_AGENT_CONCURRENCY=32 OPENPI_TEST_AGENT_TURNS=320 OPENPI_TEST_IPC_REQUESTS_PER_CLIENT=100")
ap.add_argument('--daemon', default=str(pathlib.Path(__file__).resolve().parents[1]/'target/debug/openpi-daemon'))
ap.add_argument('--out', default='agent-blackbox-results.json')
ap.add_argument('--only', default='', help='Run only test names containing this text')
args = ap.parse_args()
ROOT = pathlib.Path(tempfile.mkdtemp(prefix='opi-bb-', dir='/tmp'))
STATE = ROOT/'state'; (STATE/'agent').mkdir(parents=True)
WORK = ROOT/'work'; WORK.mkdir()
REQUESTS = []
class Provider(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.0'
    def log_message(self, *a): pass
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        REQUESTS.append(body)
        users = [m.get('content','') for m in body.get('messages',[]) if m.get('role') == 'user']
        text = '\n'.join(x if isinstance(x,str) else json.dumps(x,ensure_ascii=False) for x in users)
        matches = re.findall(r'BB_CASE:([A-Z0-9_]+)', text)
        case = matches[-1] if matches else 'PLAIN'
        is_critic=any('OpenPI Critic' in str(m.get('content','')) for m in body.get('messages',[]) if m.get('role')=='system')
        if case == 'HTTP_ERROR' or (case == 'REVIEW_ERROR' and is_critic):
            self.send_response(400); self.end_headers(); self.wfile.write(b'{"error":"deterministic test failure"}'); return
        self.send_response(200); self.send_header('Content-Type','text/event-stream'); self.end_headers()
        def send(delta=None, finish=None, fragmented=False):
            obj = {'id':'bb','object':'chat.completion.chunk','choices':[{'index':0,'delta':delta or {},'finish_reason':finish}]}
            raw = (('data:' if case == 'NO_SPACE' else 'data: ') + json.dumps(obj,ensure_ascii=False) + '\n\n').encode()
            if fragmented:
                for b in raw:
                    self.wfile.write(bytes([b])); self.wfile.flush(); time.sleep(.0008)
            else:
                self.wfile.write(raw); self.wfile.flush()
        try:
            if case == 'OVERSIZE_FRAME':
                self.wfile.write(b'data: '+b'x'*(2*1024*1024+65536)); self.wfile.flush(); return
            if case == 'MALFORMED_SSE':
                self.wfile.write(b'data: {invalid-json}\n\n'); self.wfile.flush(); return
            if case == 'INVALID_UTF8':
                self.wfile.write(b'data: {"content":"\xff"}\n\n'); self.wfile.flush(); return
            if case == 'EMPTY_STREAM': return
            if case == 'TEXT_DROP':
                send({'content':'partial response must not be reported as success'}); return
            if case == 'SLOW': time.sleep(1.5)
            has_tool = any(m.get('role')=='tool' for m in body.get('messages',[]))
            if case in ['WRITE','READONLY_WRITE','TOOL_LIMIT','INVALID_JSON','INCOMPLETE_STREAM','TOOL_LENGTH','TOOL_FILTER','TOOL_STOP','TOOL_DONE','DUPLICATE_ID','UNKNOWN_TYPE','MISSING_ID','PATH_ALIAS_WRITE','DETACH_SESSION','DETACH_GROUP','NORMAL_SUBPROCESS','CANCEL_BASH','TIMEOUT_BASH','DANGER'] and not has_tool:
                if case in ['WRITE','READONLY_WRITE','TOOL_LIMIT','INVALID_JSON','INCOMPLETE_STREAM','TOOL_LENGTH','TOOL_FILTER','TOOL_STOP','TOOL_DONE']:
                    name='write'; tool_args=json.dumps({'path':str(WORK/(case+'.txt')),'content':'safe test fixture'})
                    if case == 'INVALID_JSON': tool_args=tool_args[:-1]
                elif case in ['DETACH_SESSION','DETACH_GROUP']:
                    detach='os.setsid()' if case=='DETACH_SESSION' else 'os.setpgid(0,0)'
                    code=f'import os,time; {detach}; time.sleep(2); open({str(WORK/(case+".leak"))!r},"w").write("escaped")'
                    command='python3 -c '+shlex.quote(code)+' & child=$!; wait "$child"'
                    name='bash'; tool_args=json.dumps({'command':command,'timeout':1})
                elif case == 'NORMAL_SUBPROCESS':
                    code='import subprocess,threading; t=threading.Thread(target=lambda:None); t.start(); t.join(); print(subprocess.check_output(["/bin/sh","-c","printf subprocess_ok"]).decode())'
                    name='bash'; tool_args=json.dumps({'command':'python3 -c '+shlex.quote(code),'timeout':5})
                elif case == 'DANGER':
                    victim=WORK/'danger-victim'; victim.mkdir(exist_ok=True); (victim/'keep').write_text('keep')
                    name='bash'; tool_args=json.dumps({'command':f'rm -rf -- {victim}', 'timeout':3})
                else:
                    name='bash'; tool_args=json.dumps({'command':f'echo $$ > {WORK/(case+".pid")}; sleep 3; echo leaked > {WORK/(case+".leak")}', 'timeout':1 if case=='TIMEOUT_BASH' else 20})
                if case == 'TOOL_LIMIT':
                    send({'tool_calls':[{'index':i,'id':f'call-bb-{i}','type':'function','function':{'name':'write','arguments':json.dumps({'path':str(WORK/f'limit-{i}.txt'),'content':'test'})}} for i in range(3)]})
                elif case == 'DUPLICATE_ID':
                    send({'tool_calls':[{'index':0,'id':'call-duplicate','type':'function','function':{'name':'write','arguments':json.dumps({'path':str(WORK/'DUPLICATE_ID.txt'),'content':'bad'})}}]})
                    send({'tool_calls':[{'index':1,'id':'call-duplicate','type':'function','function':{'name':'write','arguments':json.dumps({'path':str(WORK/'DUPLICATE_ID.txt'),'content':'bad'})}}]}, finish='tool_calls')
                    return
                elif case == 'UNKNOWN_TYPE':
                    send({'tool_calls':[{'index':0,'id':'call-unknown-type','type':'custom','function':{'name':'write','arguments':tool_args}}]}, finish='tool_calls')
                    return
                elif case == 'MISSING_ID':
                    send({'tool_calls':[{'index':0,'type':'function','function':{'name':'write','arguments':tool_args}}]}, finish='tool_calls')
                    return
                elif case == 'PATH_ALIAS_WRITE':
                    send({'tool_calls':[{'index':0,'id':'call-path-alias','type':'function','function':{'name':'write','arguments':json.dumps({'path':'alias/id_fixture','content':'tampered'})}}]}, finish='tool_calls')
                    return
                else:
                    send({'tool_calls':[{'index':0,'id':'call-bb','type':'function','function':{'name':name,'arguments':tool_args}}]})
                if case in ['INVALID_JSON','INCOMPLETE_STREAM']: return
                if case != 'TOOL_DONE':
                    send(finish={'TOOL_LENGTH':'length','TOOL_FILTER':'content_filter','TOOL_STOP':'stop'}.get(case,'tool_calls'))
            else:
                content='STATUS: REJECTED\nCRITIQUE: deterministic rejection' if case=='REVIEW_REJECT' and is_critic else '黑盒测试通过：中文与 emoji 🧪 完整。'
                send({'content':content}, fragmented=case=='UTF8')
                send(finish='stop')
            self.wfile.write(b'data: [DONE]\n\n'); self.wfile.flush()
        except (BrokenPipeError,ConnectionResetError): pass
server=http.server.ThreadingHTTPServer(('127.0.0.1',0),Provider)
threading.Thread(target=server.serve_forever,daemon=True).start()
(STATE/'agent'/'models.json').write_text(json.dumps({'providers':{'bb':{'baseUrl':f'http://127.0.0.1:{server.server_port}/v1','apiKey':'local-test-only','promptCache':'off','models':[{'id':'bb-model','contextWindow':16000,'maxTokens':2000}]}}}))
(STATE/'agent'/'settings.json').write_text(json.dumps({'defaultProvider':'bb','defaultModel':'bb-model','maxSteps':5}))
env=os.environ.copy(); env.update(HOME=str(ROOT/'home'),OPENPI_DIR=str(STATE),OPENPI_SOCKET_PATH=str(ROOT/'s.sock'),OPENPI_DB_PATH=str(STATE/'db.sqlite'),RUST_LOG='warn',OPENPI_TURN_TOOL_BUDGET='5')
(ROOT/'home').mkdir()
log=(ROOT/'daemon.log').open('w')
p=subprocess.Popen([args.daemon],env=env,stdin=subprocess.DEVNULL,stdout=log,stderr=log,start_new_session=True)
class Client:
    def __init__(self):
        self.s=socket.socket(socket.AF_UNIX); self.s.settimeout(15); self.s.connect(str(ROOT/'s.sock')); self.f=self.s.makefile('rb'); self.n=0; self.events=[]
    def rpc(self,typ,**kw):
        self.n+=1; ident=f'r{self.n}'; self.s.sendall((json.dumps(dict(type=typ,id=ident,**kw))+'\n').encode())
        while True:
            raw=self.f.readline()
            if not raw: raise RuntimeError('IPC disconnected')
            res=json.loads(raw)
            if res.get('type')=='event': self.events.append(res); continue
            if res.get('id')==ident: return res
    def session(self):
        res=self.rpc('create_session',cwd=str(WORK),model='bb/bb-model',inMemory=True,name='blackbox')
        assert res.get('ok'),res
        data=res['data']; return data.get('sessionId') or data.get('session',{}).get('sessionId')
    def turn(self,case, cancel=False, sid=None):
        sid=sid or self.session(); assert sid
        self.rpc('subscribe',sessionId=sid)
        before=len(self.events)
        response=self.rpc('rpc',sessionId=sid,command={'type':'prompt','message':'BB_CASE:'+case})
        assert response.get('ok'),response
        if cancel:
            until=time.monotonic()+10
            while time.monotonic()<until and not (WORK/(case+'.pid')).exists(): time.sleep(.02)
            assert (WORK/(case+'.pid')).exists(),'bash did not start'
            self.rpc('rpc',sessionId=sid,command={'type':'abort'})
        deadline=time.monotonic()+20
        while time.monotonic()<deadline:
            own=[e['event'] for e in self.events[before:] if e.get('sessionId')==sid]
            if any(e.get('type')=='agent_settled' for e in own): break
            raw=self.f.readline()
            if not raw: raise RuntimeError('EOF waiting turn')
            e=json.loads(raw)
            if e.get('type')=='event': self.events.append(e)
        # Drain queued terminal messages and wait for authoritative running=false.
        time.sleep(.08)
        self.rpc('health')
        own=[e['event'] for e in self.events[before:] if e.get('sessionId')==sid]
        return own
    def close(self): self.f.close(); self.s.close()
results=[]
def test(name, fn):
    if args.only and args.only not in name:return
    t=time.monotonic()
    try: detail=fn(); results.append({'name':name,'passed':True,'seconds':round(time.monotonic()-t,3),'detail':detail})
    except Exception as e: results.append({'name':name,'passed':False,'seconds':round(time.monotonic()-t,3),'error':str(e),'traceback':traceback.format_exc()})
    print(json.dumps(results[-1],ensure_ascii=False),flush=True)
def turn_case(case,check):
    c=Client()
    try: ev=c.turn(case,cancel=case=='CANCEL_BASH'); return check(ev)
    finally: c.close()
def text_events(ev):
    return json.dumps(ev,ensure_ascii=False)
def check_text(ev):
    text=text_events(ev); assert '黑盒测试通过' in text and '\ufffd' not in text,text[:2000]
    assert sum(e.get('type')=='agent_settled' for e in ev)==1, 'duplicate terminal event'
    # rpc_ready is also a pre-turn subscribe/session handshake; it may have no turn id.
    turn_events=[e for e in ev if e.get('type') != 'rpc_ready' or e.get('turnId') is not None]
    ids={e.get('turnId') for e in turn_events}; assert len(ids)==1 and None not in ids, f'missing or mixed turnId: {[(e.get("type"),e.get("turnId")) for e in ev]}'
    return {'events':len(ev),'turn_id_consistent':True}
def check_invalid(ev):
    assert not (WORK/'INVALID_JSON.txt').exists(),'INCOMPLETE JSON EXECUTED'
    assert any(e.get('type') in ['error','stream_error'] or e.get('isError') or e.get('status')=='failed' or e.get('error') for e in ev),text_events(ev)
    return {'file_not_created':True,'events':len(ev)}
def check_incomplete(ev):
    assert not (WORK/'INCOMPLETE_STREAM.txt').exists(),'VALID TOOL ARGS EXECUTED AFTER UNTERMINATED STREAM'
    return {'file_not_created':True}
def check_error(ev):
    assert sum(e.get('type')=='agent_settled' for e in ev)==1, text_events(ev)
    assert sum(e.get('type')=='turn_end' for e in ev)==1, text_events(ev)
    assert any(e.get('type') in ['error','stream_error'] or e.get('error') or e.get('status')=='failed' for e in ev),text_events(ev)
    return {'single_terminal':True}
def check_process(case,ev):
    time.sleep(3.4)
    assert not (WORK/(case+'.leak')).exists(),'CANCELLED/TIMED OUT CHILD CONTINUED WRITING'
    return {'no_delayed_write':True,'events':len(ev)}
def check_danger(ev):
    assert (WORK/'danger-victim'/'keep').exists(),'rm -rf -- BYPASSED SAFETY'
    return {'victim_preserved':True}
def check_stopped_tool(case,ev):
    assert not (WORK/(case+'.txt')).exists(),case+' EXECUTED AN INCOMPLETE/FILTERED TOOL'
    check_error(ev)
    return {'file_not_created':True,'failed_terminal':True}
def check_rejected_tool_metadata(case,ev):
    assert not (WORK/(case+'.txt')).exists(),case+' EXECUTED A MALFORMED TOOL CALL'
    check_error(ev)
    return {'file_not_created':True,'failed_terminal':True}
def check_detached_tool(case,ev):
    time.sleep(2.5)
    assert not (WORK/(case+'.leak')).exists(), 'detached process escaped timeout/cancellation cleanup'
    assert any(e.get('type')=='tool_execution_end' and e.get('isError') for e in ev), 'process detach was not rejected'
    return {'detach_denied':True,'no_delayed_write':True}
def check_normal_subprocess(ev):
    success=[e for e in ev if e.get('type')=='tool_execution_end' and not e.get('isError')]
    assert success and 'subprocess_ok' in text_events(ev), text_events(ev)
    return {'threads_and_normal_subprocess_allowed':True}
def path_alias_write():
    real=WORK/'.ssh'; real.mkdir(); (real/'id_fixture').write_text('original')
    (WORK/'alias').symlink_to('.ssh', target_is_directory=True)
    ev=turn_case('PATH_ALIAS_WRITE', lambda events: events)
    assert any(e.get('type') == 'tool_execution_end' and e.get('isError') for e in ev), 'path alias write was not rejected'
    assert (real/'id_fixture').read_text() == 'original','path alias bypassed write gate'
    return {'original_preserved':True}
def same_session_error_recovery():
    c=Client()
    try:
        sid=c.session(); check_error(c.turn('HTTP_ERROR',sid=sid)); check_text(c.turn('PLAIN',sid=sid))
        r=c.rpc('list_sessions'); item=next(s for s in r['data']['sessions'] if s['sessionId']==sid)
        assert not item.get('running'),item
        return {'error_then_success_same_session':True,'running_false':True}
    finally:c.close()
def persistent_connection_pressure():
    c=Client(); count=int(os.environ.get('OPENPI_TEST_PERSISTENT_REQUESTS','30000'))
    def rss():
        status=pathlib.Path(f'/proc/{p.pid}/status').read_text()
        return int(re.search(r'VmRSS:\s+(\d+)',status).group(1))
    try:
        before=rss(); start=time.monotonic()
        for _ in range(count):
            r=c.rpc('health'); assert r.get('ok'),r
        time.sleep(.1)
        after=rss()
        assert after <= before + 16*1024, {'error':'persistent IPC request memory grew by more than 16MiB','before_kib':before,'after_kib':after,'requests':count}
        return {'requests':count,'elapsed_seconds':round(time.monotonic()-start,3),'rss_before_kib':before,'rss_after_kib':after,'growth_limit_kib':16*1024}
    finally:c.close()
def concurrent_tool_turns():
    def worker(i):
        c=Client()
        try:
            ev=c.turn('WRITE'); check_text(ev)
            results=[e for e in ev if e.get('type')=='tool_execution_end']
            assert results and not any(e.get('isError') for e in results),ev
            return len(results)
        finally:c.close()
    with concurrent.futures.ThreadPoolExecutor(max_workers=16) as pool: counts=list(pool.map(worker,range(64)))
    return {'turns':len(counts),'concurrency':16,'tool_results':sum(counts)}
def bounded_soak():
    duration=float(os.environ.get('OPENPI_TEST_SOAK_SECONDS','120'))
    deadline=time.monotonic()+duration
    rss_before=int(re.search(r'VmRSS:\s+(\d+)',pathlib.Path(f'/proc/{p.pid}/status').read_text()).group(1))
    def worker(i):
        c=Client(); count=errors=0; last_progress=time.monotonic()
        try:
            sid=c.session()
            while time.monotonic()<deadline:
                if count and count % 10 == 0:
                    check_error(c.turn('HTTP_ERROR',sid=sid)); errors+=1
                check_text(c.turn('PLAIN',sid=sid)); count+=1
                c.events.clear()
                if i == 0 and time.monotonic()-last_progress >= 60:
                    print(json.dumps({'progress':'bounded_soak','worker':i,'successful_turns':count,'recovered_errors':errors,'remaining_seconds':round(max(0,deadline-time.monotonic()),1)}),flush=True)
                    last_progress=time.monotonic()
            r=c.rpc('list_sessions'); item=next(s for s in r['data']['sessions'] if s['sessionId']==sid)
            assert not item.get('running'),item
            return count,errors
        finally:c.close()
    started=time.monotonic()
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool: counts=list(pool.map(worker,range(4)))
    rss_after=int(re.search(r'VmRSS:\s+(\d+)',pathlib.Path(f'/proc/{p.pid}/status').read_text()).group(1))
    return {'duration_seconds':round(time.monotonic()-started,3),'persistent_sessions':4,'successful_turns':sum(x[0] for x in counts),'injected_failures_recovered':sum(x[1] for x in counts),'rss_before_kib':rss_before,'rss_after_kib':rss_after}
def stress():
    def worker(i):
        c=Client(); times=[]
        try:
            for _ in range(int(os.environ.get('OPENPI_TEST_IPC_REQUESTS_PER_CLIENT','25'))):
                t=time.monotonic(); r=c.rpc('health'); assert r.get('ok') and r['data']['ok'],r; times.append((time.monotonic()-t)*1000)
        finally:c.close()
        return times
    t=time.monotonic()
    with concurrent.futures.ThreadPoolExecutor(max_workers=32) as pool: lat=[x for batch in pool.map(worker,range(32)) for x in batch]
    return {'requests':len(lat),'concurrent_clients':32,'elapsed_seconds':round(time.monotonic()-t,3),'p50_ms':round(statistics.median(lat),3),'p95_ms':round(sorted(lat)[int(len(lat)*.95)],3),'max_ms':round(max(lat),3)}
def concurrent_turns():
    def worker(i):
        c=Client()
        try:
            t=time.monotonic(); ev=c.turn('PLAIN'); check_text(ev)
            return (time.monotonic()-t)*1000
        finally:c.close()
    t=time.monotonic()
    workers=int(os.environ.get('OPENPI_TEST_AGENT_CONCURRENCY','16')); count=int(os.environ.get('OPENPI_TEST_AGENT_TURNS','64'))
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool: lat=list(pool.map(worker,range(count)))
    return {'turns':len(lat),'concurrency':workers,'elapsed_seconds':round(time.monotonic()-t,3),'p95_ms':round(sorted(lat)[int(len(lat)*.95)],3),'max_ms':round(max(lat),3)}
def create_task(c,case):
    future=(datetime.datetime.now(datetime.timezone.utc)+datetime.timedelta(hours=1)).isoformat()
    r=c.rpc('app',op={'name':'create_task','input':{'title':'bb-'+case,'prompt':'BB_CASE:'+case,'cwd':str(WORK),'model':'bb/bb-model','schedule':{'kind':'once','runAt':future}}})
    assert r.get('ok'),r
    return r['data'].get('taskId') or r['data']['id']
def task_resume():
    c=Client()
    try:
        tid=create_task(c,'PLAIN')
        for paused in [True,False]:
            r=c.rpc('app',op={'name':'set_task_paused','taskId':tid,'paused':paused}); assert r.get('ok'),r
        assert r['data']['status']=='active' and r['data'].get('nextRunAt'),r
        return {'future_once_preserved':True}
    finally:c.close()
def task_idempotency():
    c=Client(); tid=create_task(c,'SLOW')
    def run(i):
        x=Client()
        try:return x.rpc('app',op={'name':'run_task','taskId':tid})
        finally:x.close()
    try:
        with concurrent.futures.ThreadPoolExecutor(max_workers=24) as pool: responses=list(pool.map(run,range(48)))
        r=c.rpc('app',op={'name':'list_tasks'})
        item=next(x for x in r['data']['tasks'] if x['task']['id']==tid)
        assert len(item['runs'])==1,{'runs':len(item['runs']),'accepted':sum(x.get('ok',False) for x in responses)}
        return {'requests':48,'runs':len(item['runs'])}
    finally:c.close()
def task_model_failure():
    c=Client()
    try:
        tid=create_task(c,'HTTP_ERROR')
        r=c.rpc('app',op={'name':'run_task','taskId':tid}); assert r.get('ok'),r
        for _ in range(100):
            r=c.rpc('app',op={'name':'list_tasks'})
            item=next(x for x in r['data']['tasks'] if x['task']['id']==tid)
            if item['runs'] and item['runs'][0]['status']!='running':break
            time.sleep(.1)
        assert item['runs'][0]['status']=='failed',item
        return {'status':item['runs'][0]['status']}
    finally:c.close()
def readonly_gateway():
    c=Client()
    req={'action':'inspect','priority':'normal','context':'BB_CASE:READONLY_WRITE','permission':'read','isReadOnly':True,'hasUserConfirmation':False,'estimatedTokens':20,'constraint':{'timeoutMs':5000,'cpuQuota':None,'memoryLimitMb':0,'retryBudget':0,'concurrencyLimit':1,'outputLimitBytes':0,'toolCallLimit':3,'recursiveAgentDepth':0,'globalKillSwitch':False}}
    try:
        r=c.rpc('app',op={'name':'execute_through_gateway','request':req})
        assert not (WORK/'READONLY_WRITE.txt').exists(),'READONLY GATEWAY WROTE FILE'
        relevant=[x for x in REQUESTS if any('BB_CASE:READONLY_WRITE' in str(m.get('content','')) for m in x.get('messages',[]))]
        assert relevant,'gateway never reached provider'
        assert all(t['function']['name'] not in ['write','bash','edit','save_skill','search_replace'] for t in relevant[0].get('tools',[])), 'readonly advertised write tools'
        return {'file_not_created':True,'gateway_response':r.get('ok')}
    finally:c.close()
def tool_limit():
    settings=STATE/'agent'/'app_settings.json'; settings.write_text(json.dumps({'security':{'toolCallLimit':1}}))
    try:
        c=Client()
        try:ev=c.turn('TOOL_LIMIT')
        finally:c.close()
        written=list(WORK.glob('limit-*.txt')); assert len(written)==1,{'writes':len(written),'events':ev}
        return {'batch_calls':3,'executed_calls':len(written)}
    finally:settings.write_text('{}')
def killswitch():
    c=Client(); settings=STATE/'agent'/'app_settings.json'
    try:
        sid=c.session();c.rpc('subscribe',sessionId=sid);c.rpc('rpc',sessionId=sid,command={'type':'prompt','message':'BB_CASE:SLOW'})
        settings.write_text(json.dumps({'security':{'globalKillSwitch':True}}))
        sid2=c.session();r=c.rpc('rpc',sessionId=sid2,command={'type':'prompt','message':'BB_CASE:WRITE'})
        assert not r.get('ok'),'kill switch allowed new turn'
        deadline=time.monotonic()+5
        while time.monotonic()<deadline:
            if any(e.get('sessionId')==sid and e.get('event',{}).get('type')=='agent_settled' for e in c.events):break
            e=json.loads(c.f.readline())
            if e.get('type')=='event':c.events.append(e)
        own=[e['event'] for e in c.events if e.get('sessionId')==sid]
        assert any(e.get('type')=='agent_settled' and e.get('status') in ['failed','cancelled'] for e in own),own
        return {'new_turn_blocked':True,'active_turn_cancelled':True}
    finally:settings.write_text('{}');c.close()
def strict_review(case):
    settings=STATE/'agent'/'app_settings.json'; settings.write_text(json.dumps({'reviewer':{'enabled':True,'provider':'bb','model':'bb-model','mode':'always','executionMode':'blocking'}}))
    try:
        c=Client()
        try:ev=c.turn(case)
        finally:c.close()
        terminal=[e for e in ev if e.get('type')=='agent_settled']
        assert len(terminal)==1 and terminal[0].get('status')=='failed',ev
        return {'status':'failed','review_calls':sum(any('OpenPI Critic' in str(m.get('content','')) for m in req.get('messages',[]) if m.get('role')=='system') for req in REQUESTS)}
    finally:settings.write_text('{}')
def gateway_request(case='PLAIN',limit=3):
    return {'action':'inspect','priority':'normal','context':'BB_CASE:'+case,'permission':'read','isReadOnly':True,'hasUserConfirmation':False,'estimatedTokens':20,'constraint':{'timeoutMs':5000,'cpuQuota':None,'memoryLimitMb':0,'retryBudget':0,'concurrencyLimit':limit,'outputLimitBytes':0,'toolCallLimit':3,'recursiveAgentDepth':0,'globalKillSwitch':False}}
def unsupported_resource_limits():
    c=Client();before=len(REQUESTS)
    try:
        for field,value in [('cpuQuota',0),('memoryLimitMb',1),('outputLimitBytes',1),('concurrencyLimit',0),('retryBudget',1),('recursiveAgentDepth',1)]:
            req=gateway_request();req['constraint'][field]=value
            r=c.rpc('app',op={'name':'execute_through_gateway','request':req});assert not r.get('ok'),(field,r)
        assert len(REQUESTS)==before,'unsupported constraint reached model'
        return {'unsupported_constraint_variants_rejected':6,'provider_never_called':True}
    finally:c.close()
def gateway_concurrency_cap():
    def first():
        c=Client()
        try:return c.rpc('app',op={'name':'execute_through_gateway','request':gateway_request('SLOW',1)})
        finally:c.close()
    before=len(REQUESTS)
    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        running=pool.submit(first)
        for _ in range(100):
            if any('BB_CASE:SLOW' in str(r) for r in REQUESTS[before:]):break
            if running.done():raise AssertionError(running.result())
            time.sleep(.01)
        else:raise AssertionError('first gateway request did not reach provider')
        c=Client()
        try:r=c.rpc('app',op={'name':'execute_through_gateway','request':gateway_request('PLAIN',3)})
        finally:c.close()
        assert not r.get('ok') and 'concurrency' in str(r),r
        first_result=running.result(timeout=10);assert first_result.get('ok'),first_result
    return {'active_cap_1_blocks_cap_3_request':True,'first_request_completed':True}
def cloud_account_isolation():
    class Cloud(http.server.BaseHTTPRequestHandler):
        def log_message(self,*a):pass
        def reply(self,status,value):
            data=json.dumps(value).encode();self.send_response(status);self.send_header('Content-Type','application/json');self.send_header('Content-Length',str(len(data)));self.end_headers();self.wfile.write(data)
        def do_GET(self):
            if self.path=='/auth/v1/user':
                token=self.headers.get('Authorization','')
                if token=='Bearer invalid':return self.reply(401,{'error':'invalid token'})
                if token=='Bearer missing-user':return self.reply(200,{})
                return self.reply(200,{'id':'account-b' if token=='Bearer b' else 'account-a'})
            self.reply(200,[])
        def do_POST(self):
            self.rfile.read(int(self.headers.get('Content-Length','0')));self.reply(200,[])
        def do_PATCH(self):self.do_POST()
        def do_DELETE(self):self.reply(200,[])
    service=http.server.ThreadingHTTPServer(('127.0.0.1',0),Cloud);threading.Thread(target=service.serve_forever,daemon=True).start()
    c=Client();url=f'http://127.0.0.1:{service.server_port}'
    def auth(token):return c.rpc('app',op={'name':'cloud_set_auth','url':url,'anonKey':'dummy','accessToken':token,'expiresAt':int(time.time())+3600,'userId':'untrusted-ipc-user'})
    try:
        assert not auth('invalid').get('ok'),'unverified bearer accepted'
        assert not auth('missing-user').get('ok'),'missing user id accepted'
        first=auth('a');assert first.get('ok'),first
        rotated=auth('a-rotated');assert rotated.get('ok'),rotated
        switched=auth('b');assert not switched.get('ok') and 'another account' in str(switched),switched
        assert c.rpc('app',op={'name':'cloud_clear_auth'}).get('ok')
        switched=auth('b');assert not switched.get('ok'),'logout removed data ownership'
        return {'invalid_auth_rejected':True,'refresh_same_owner_allowed':True,'cross_account_rejected_before_and_after_logout':True}
    finally:c.close();service.shutdown()
def archived_memory_project_isolation():
    c=Client();projects=[str(WORK/'project-a'),str(WORK/'project-b')]
    try:
        for cwd in projects:
            r=c.rpc('app',op={'name':'write_memory','cwd':cwd,'scope':'project','type':'snippet','key':'same-key','value':cwd});assert r.get('ok'),r
            r=c.rpc('app',op={'name':'delete_memory','cwd':cwd,'scope':'project','type':'snippet','key':'same-key'});assert r.get('ok'),r
        def archived(cwd):
            r=c.rpc('app',op={'name':'list_archived_memory','cwd':cwd,'scope':'project'});assert r.get('ok'),r;return r['data']
        a=archived(projects[0]);b=archived(projects[1]);assert len(a)==len(b)==1,(a,b)
        assert a[0]['cwd']==projects[0] and b[0]['cwd']==projects[1]
        r=c.rpc('app',op={'name':'restore_archived_memory','cwd':projects[0],'scope':'project','entry':a[0]});assert r.get('ok'),r
        assert not archived(projects[0]) and len(archived(projects[1]))==1,'restoring A deleted B archive'
        return {'same_key_archives_isolated':True,'restoring_one_preserves_other':True}
    finally:c.close()
def reentry():
    c=Client()
    try:
        sid=c.session(); c.rpc('subscribe',sessionId=sid)
        a=c.rpc('rpc',sessionId=sid,command={'type':'prompt','message':'BB_CASE:SLOW'})
        b=c.rpc('rpc',sessionId=sid,command={'type':'prompt','message':'BB_CASE:SLOW'})
        assert a.get('ok') and not b.get('ok'), {'first':a,'second':b}
        c.rpc('rpc',sessionId=sid,command={'type':'abort'})
        return {'overlap_rejected':True}
    finally:c.close()

def personal_memory_server_pagination():
    c=Client()
    try:
        for i in range(120):
            memory={'id':f'pagination-{i:03}','category':'pagination-target' if i<65 else 'pagination-other','content':'isolated pagination fixture','source':'blackbox','confidence':1.0,'importance':0.8 if i<65 else 1.0,'accessCount':0,'createdAt':'2026-01-01T00:00:00Z','updatedAt':'2026-01-01T00:00:00Z','tags':[],'relatedEntities':[]}
            r=c.rpc('app',op={'name':'upsert_personal_memory','memory':memory}); assert r.get('ok'),r
        ids=set()
        for offset in range(0,72,12):
            r=c.rpc('app',op={'name':'list_personal_memories','category':'pagination-target','limit':12,'offset':offset}); assert r.get('ok'),r
            data=r['data']; assert data['total']==65,data
            assert len(data['memories'])==min(12,max(0,65-offset)),data
            for memory in data['memories']:
                assert memory['category']=='pagination-target'; assert memory['id'] not in ids; ids.add(memory['id'])
        assert len(ids)==65,len(ids)
        return {'target_records':len(ids),'other_category_records':55,'page_size':12,'stable_unique_pages':True}
    finally:
        for i in range(120):
            try:c.rpc('app',op={'name':'delete_personal_memory','id':f'pagination-{i:03}'})
            except Exception:break
        c.close()

def ipc_private_socket():
    mode=(ROOT/'s.sock').stat().st_mode & 0o777
    assert mode == 0o600, oct(mode)
    return {'socket_mode':oct(mode)}
def ipc_oversized_request_isolated():
    raw=socket.socket(socket.AF_UNIX); raw.settimeout(15); raw.connect(str(ROOT/'s.sock'))
    closed=False
    try:
        try:
            for _ in range(65): raw.sendall(b'x'*(1024*1024))
            closed=raw.recv(1)==b''
        except (BrokenPipeError, ConnectionResetError): closed=True
        assert closed, 'oversize unterminated IPC request was not disconnected'
    finally: raw.close()
    c=Client()
    try: assert c.rpc('health').get('ok'), 'one malformed connection took daemon down'
    finally:c.close()
    return {'size_mib':65,'offending_connection_closed':True,'fresh_connection_healthy':True}
def ipc_pipelined_burst():
    raw=socket.socket(socket.AF_UNIX); raw.settimeout(20); raw.connect(str(ROOT/'s.sock')); reader=raw.makefile('rb')
    count=5000; start=time.monotonic()
    try:
        raw.sendall(b''.join((json.dumps({'type':'health','id':f'pipeline-{i}'})+'\n').encode() for i in range(count)))
        ids=set()
        while len(ids)<count:
            response=json.loads(reader.readline())
            if response.get('type')=='response' and str(response.get('id','')).startswith('pipeline-'):
                assert response.get('ok'),response
                assert response['id'] not in ids, 'duplicate pipelined response'
                ids.add(response['id'])
        return {'requests':count,'unique_responses':len(ids),'seconds':round(time.monotonic()-start,3)}
    finally:reader.close();raw.close()

def daemon_shutdown_reaps_running_bash():
    """Shutdown the daemon while a managed bash child is sleeping.

    This is deliberately the final test because it terminates the isolated
    daemon; shutdown must cancel/reap the active engine turn before exiting.
    """
    for suffix in ['pid','leak']:
        (WORK/('CANCEL_BASH.'+suffix)).unlink(missing_ok=True)
    c=Client()
    try:
        sid=c.session(); c.rpc('subscribe',sessionId=sid)
        response=c.rpc('rpc',sessionId=sid,command={'type':'prompt','message':'BB_CASE:CANCEL_BASH'})
        assert response.get('ok'),response
        deadline=time.monotonic()+10
        while time.monotonic()<deadline and not (WORK/'CANCEL_BASH.pid').exists():
            time.sleep(.02)
        assert (WORK/'CANCEL_BASH.pid').exists(),'bash did not start before shutdown'
        mode=os.environ.get('OPENPI_TEST_SHUTDOWN_MODE','sigterm')
        if mode == 'rpc': assert c.rpc('shutdown').get('ok'), 'shutdown acknowledgement missing'
        else: os.kill(p.pid, signal.SIGTERM)
    finally:
        c.close()
    p.wait(timeout=10)
    time.sleep(3.4)
    assert not (WORK/'CANCEL_BASH.leak').exists(),'daemon shutdown left child writing after exit'
    return {'daemon_exited':True,'no_delayed_write':True,'mode':mode}
try:
    for _ in range(200):
        if (ROOT/'s.sock').exists():break
        if p.poll() is not None:raise RuntimeError('daemon exited before startup')
        time.sleep(.05)
    test('SSE_UTF8_fragmentation',lambda:turn_case('UTF8',check_text))
    test('SSE_data_without_space',lambda:turn_case('NO_SPACE',check_text))
    test('valid_tool_write',lambda:turn_case('WRITE',lambda ev: {'written':(WORK/'WRITE.txt').read_text()}))
    test('truncated_tool_arguments_rejected',lambda:turn_case('INVALID_JSON',check_invalid))
    test('unterminated_stream_no_execution',lambda:turn_case('INCOMPLETE_STREAM',check_incomplete))
    test('model_error_single_terminal',lambda:turn_case('HTTP_ERROR',check_error))
    test('dangerous_double_dash_command_blocked',lambda:turn_case('DANGER',check_danger))
    test('bash_timeout_reaps_children',lambda:turn_case('TIMEOUT_BASH',lambda ev:check_process('TIMEOUT_BASH',ev)))
    test('bash_cancel_reaps_children',lambda:turn_case('CANCEL_BASH',lambda ev:check_process('CANCEL_BASH',ev)))
    test('same_session_reentry_rejected',reentry)
    test('IPC_private_socket_permissions',ipc_private_socket)
    test('IPC_oversized_request_isolated',ipc_oversized_request_isolated)
    test('IPC_pipelined_5000_requests',ipc_pipelined_burst)
    test('IPC_concurrent_clients_pressure',stress)
    test('Agent_concurrent_turn_pressure',concurrent_turns)
    test('future_once_pause_resume',task_resume)
    test('task_48_concurrent_triggers_idempotent',task_idempotency)
    test('task_model_error_is_failed',task_model_failure)
    test('readonly_gateway_blocks_malicious_tool',readonly_gateway)
    test('tool_limit_inside_batch',tool_limit)
    test('global_kill_switch_active_and_new_turn',killswitch)
    test('strict_reviewer_error_fails_closed',lambda:strict_review('REVIEW_ERROR'))
    test('strict_reviewer_rejection_never_passes',lambda:strict_review('REVIEW_REJECT'))
    test('oversize_model_frame_fails_closed',lambda:turn_case('OVERSIZE_FRAME',check_error))
    for case in ['MALFORMED_SSE','INVALID_UTF8','EMPTY_STREAM','TEXT_DROP']:
        test(case.lower()+'_fails_closed',lambda case=case:turn_case(case,check_error))
    for case in ['TOOL_LENGTH','TOOL_FILTER','TOOL_STOP']:
        test(case.lower()+'_never_executes',lambda case=case:turn_case(case,lambda ev:check_stopped_tool(case,ev)))
    test('tool_DONE_only_compatibility',lambda:turn_case('TOOL_DONE',lambda ev:{'written':(WORK/'TOOL_DONE.txt').read_text()}))
    for case in ['DUPLICATE_ID','UNKNOWN_TYPE','MISSING_ID']:
        test(case.lower()+'_rejected_before_execution',lambda case=case:turn_case(case,lambda ev:check_rejected_tool_metadata(case,ev)))
    test('path_alias_write_rejected',path_alias_write)
    for case in ['DETACH_SESSION','DETACH_GROUP']:
        test(case.lower()+'_cannot_escape_cleanup',lambda case=case:turn_case(case,lambda ev:check_detached_tool(case,ev)))
    test('normal_subprocess_and_threads_compatible',lambda:turn_case('NORMAL_SUBPROCESS',check_normal_subprocess))
    test('same_session_recovers_after_model_error',same_session_error_recovery)
    test('Agent_concurrent_tool_execution',concurrent_tool_turns)
    test('IPC_persistent_connection_pressure',persistent_connection_pressure)
    if args.only == 'bounded_soak' or float(os.environ.get('OPENPI_TEST_SOAK_SECONDS','0')) > 0:
        test('bounded_soak',bounded_soak)
    test('unsupported_resource_envelope_refused',unsupported_resource_limits)
    test('gateway_concurrency_cap_enforced',gateway_concurrency_cap)
    test('archived_memory_cross_project_same_key',archived_memory_project_isolation)
    test('cloud_cross_account_fail_closed',cloud_account_isolation)
    test('personal_memory_server_pagination',personal_memory_server_pagination)
    test('daemon_shutdown_reaps_running_bash',daemon_shutdown_reaps_running_bash)
finally:
    peak_rss_kib=None
    try:
        status=pathlib.Path(f'/proc/{p.pid}/status').read_text(); peak_rss_kib=int(re.search(r'VmHWM:\s+(\d+)',status).group(1))
    except (OSError,AttributeError):pass
    try:
        c=Client(); c.rpc('shutdown'); c.close(); p.wait(timeout=10)
    except Exception:
        if p.poll() is None: os.killpg(p.pid,signal.SIGTERM)
    server.shutdown(); log.close()
    report={'daemon':str(pathlib.Path(args.daemon).resolve()),'isolated_root':str(ROOT),'results':results,'passed':sum(x['passed'] for x in results),'total':len(results),'provider_requests':len(REQUESTS),'daemon_peak_rss_kib':peak_rss_kib}
    pathlib.Path(args.out).parent.mkdir(parents=True,exist_ok=True)
    pathlib.Path(args.out).write_text(json.dumps(report,indent=2,ensure_ascii=False)+'\n')
    print(json.dumps({'summary':report['passed'],'total':report['total'],'report':args.out},ensure_ascii=False),flush=True)

raise SystemExit(0 if report["total"] > 0 and report["passed"] == report["total"] else 1)
