"""Opt-in Windows Strata smoke. Uses the operator's local Pi config and real models."""
import importlib.util
import json
import pathlib
import shutil
import subprocess
import sys
import threading
import time

home = pathlib.Path.home()
root = pathlib.Path(__file__).resolve().parent
mode = sys.argv[1]
if mode not in ('solo', 'pair'):
    raise SystemExit('Specify solo or pair')
spec = importlib.util.spec_from_file_location('gateway', home / 'strata-debug/deploy/qwen4-gateway.py')
g = importlib.util.module_from_spec(spec)
spec.loader.exec_module(g)
def gateway_log(event, *args):
    if event in ('lease error', 'inference proxy error'):
        print(event, 'GPU threshold' if 'GPU busy' in str(args) else 'gateway failure', flush=True)
    elif event in ('worker starting', 'worker ready', 'worker stopped'):
        print(event, *args, flush=True)

g.log = gateway_log
server = g.Server(('127.0.0.1', g.PORT), g.Handler)
threading.Thread(target=g.watch, daemon=True).start()
threading.Thread(target=server.serve_forever, daemon=True).start()
start = time.monotonic()
trace = []

def report(*args):
    print(round(time.monotonic()-start, 1), *args, flush=True)

def watch():
    while True:
        with g.lock:
            s = g.lease_status()
            row = (s['model'], s['worker_pid'], s['leases'], s['active'], sum(s['subagent_leases'].values()))
        if not trace or trace[-1] != row:
            trace.append(row)
            report('model,pid,leases,active,child', *row, 'freeMiB', g.free_gpu())
        time.sleep(.08)

threading.Thread(target=watch, daemon=True).start()
steps = []
expected = []
for key in (['alpha'] if mode == 'solo' else ['alpha', 'beta']):
    fixture = root / ('handoff-' + key + '.txt')
    expected.append(fixture.read_text().strip())
    steps.append(dict(key=key, label='Read '+key, agent='worker', task='Read exactly this file using read: '+fixture.as_posix()+'. Reply with only its exact content. Do not edit files, run commands or delegate.'))
script = 'return await runs.all('+json.dumps(steps)+');'
prompt = 'Controlled test. Use only the subagent tool. The worker agent is available. Submit ONE call with workflowScript exactly as follows:\n'+script+'\nWait for the workflow result, then return the exact strings read by the workers. Never guess, repeat a call, or read the files yourself.'
model = 'muse-local/muse-glimmer' if mode == 'pair' else 'openai/gpt-6.3-astra'
args = [shutil.which('node'), str(home/'.pi/agent/bin/pi-launcher.js'), '--offline','--no-mcp','--no-skills','--no-context-files','--no-session','--mode','json','--model',model,'--thinking','low','--tools','subagent','-p',prompt]
try:
    if g.free_gpu() < 10500:
        raise SystemExit('Insufficient free GPU memory: need 10500 MiB')
    proc = subprocess.Popen(args, cwd=root, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL)
    last = ''
    for line in proc.stdout:
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if event.get('type') == 'tool_execution_end':
            report('tool', event.get('toolName'), 'error', event.get('isError'))
        if event.get('type') != 'message_end':
            continue
        m = event['message']
        if m.get('role') == 'assistant':
            last = ' '.join(b.get('text','') for b in m.get('content',[]) if b.get('type') == 'text')
            report('assistant',m.get('provider'),m.get('model'),m.get('stopReason'),'markers',sum(x in last for x in expected))
            if m.get('stopReason') == 'error':
                report('error category', [s for s in ('503','401','429','GPU busy','lease','gateway','connection','model not found') if s in m.get('errorMessage','')])
    code = proc.wait()
    time.sleep(1)
    report('exit',code,'final freeMiB',g.free_gpu())
    assert code == 0 and all(x in last for x in expected), 'missing result'
    assert trace[-1] == (None,None,0,0,0), 'not released'
    if mode == 'pair':
        pair = [r for r in trace if r[0] == g.SUBAGENT_QWEN and r[2:] == (2,2,2)]
        assert pair and len({r[1] for r in pair}) == 1, 'no two simultaneous inferences'
        pos = trace.index(pair[0])
        muse = lambda rows: {r[1] for r in rows if r[0]=='muse-glimmer' and r[3]==1}
        before, after = muse(trace[:pos]), muse(trace[pos+1:])
        assert before and after and before.isdisjoint(after), 'Muse did not reload'
    else:
        assert any(r[0] == g.SOLO_QWEN and r[2:] == (1,1,1) for r in trace)
    report('PASS',mode)
finally:
    server.shutdown()
    server.server_close()
    with g.lock:
        if not g.leases and not g.active:
            g.stop()
