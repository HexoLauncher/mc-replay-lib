"""Benchmark both replay backends, including shader/size/seek and proxy costs."""
import argparse, json, pathlib, random, statistics, time, urllib.request, urllib.error


def request(url, body=None):
    started = time.perf_counter()
    req = urllib.request.Request(url, data=None if body is None else json.dumps(body).encode(), headers={'Content-Type': 'application/json'})
    try:
        response = urllib.request.urlopen(req, timeout=300)
    except urllib.error.HTTPError as error:
        raise RuntimeError(f'{url}: {error.read().decode()}') from error
    with response:
        first = time.perf_counter()
        payload = response.read()
        headers = {k.lower(): v for k, v in response.headers.items()}
    return payload, headers, (time.perf_counter()-started)*1000, (time.perf_counter()-first)*1000


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--bridge', default='http://127.0.0.1:7879')
    parser.add_argument('--editor', default='http://127.0.0.1:7878')
    parser.add_argument('--recording')
    parser.add_argument('--output', required=True)
    parser.add_argument('--save-frame')
    parser.add_argument('--quick', action='store_true')
    parser.add_argument('--depth', action='store_true')
    parser.add_argument('--camera-only', action='store_true')
    parser.add_argument('--samples', type=int, default=8)
    parser.add_argument('--shaders', choices=['both','on','off'], default='both')
    parser.add_argument('--routes', choices=['both','direct','proxy'], default='both')
    args = parser.parse_args()
    if args.samples < 2: parser.error('--samples must be >= 2')
    if args.recording:
        path = str(pathlib.Path(args.recording).resolve())
        request(args.editor+'/api/replay/open', {'path':path})
        request(args.bridge+'/open', {'path':path})
    summary = json.loads(request(args.editor+'/api/status')[0])['summary']
    position = summary['trajectories'][0]['samples'][0][1:4]
    position[1] += 1.62
    if args.quick: request(args.bridge+'/quick', {'enabled':True})
    status = json.loads(request(args.bridge+'/status')[0])
    duration = status['duration_ms']
    base = min(6800, duration//3)
    rng = random.Random(42)
    scenarios = {'camera':[base]*args.samples,
        'forward25':[min(duration, base+i*25) for i in range(args.samples)],
        'backward50':[max(0, base-i*50) for i in range(args.samples)],
        'random':[rng.randrange(max(1,duration//50))*50 for _ in range(args.samples)]}
    if args.camera_only: scenarios = {'camera': scenarios['camera']}
    result = {'status':status, 'position':position, 'rows':[], 'warmups':[], 'summary':[]}
    phases = {'jump_ms':'x-bridge-jump-ms', 'wait_frames':'x-bridge-wait-frames',
        'client_ms':'x-bridge-total-ms', 'readback_ms':'x-bridge-readback-ms',
        'encode_ms':'x-bridge-encode-ms', 'scale_ms':'x-bridge-scale-ms',
        'http_ms':'x-bridge-http-ms', 'proxy_ms':'x-editor-proxy-ms', 'depth_ms':'x-bridge-depth-ms'}
    def frame(route, shader, size, scenario, i, ms, warm=False):
        height = (225 if i%2==0 else 450) if size=='alternating' else int(size)
        body = {'replay_ms':ms, 'position':position, 'forward':[i*.015,0,-1],
            'fov_deg':70, 'width':round(height*16/9/8)*8, 'height':height,
            'interactive':height==225, 'shaders':shader}
        if args.depth: body['depth'] = True
        url = args.bridge+'/frame' if route=='direct' else args.editor+'/api/replay/frame'
        payload, headers, elapsed, transfer = request(url, body)
        row = dict(route=route, shaders=shader, size=size, scenario=scenario, index=i,
            requested_ms=ms, elapsed_ms=elapsed, transfer_ms=transfer, bytes=len(payload),
            depth=headers.get('x-bridge-depth'),
            terrain=headers.get('x-bridge-terrain-complete'), reached_ms=headers.get('x-bridge-replay-ms'), headers=headers)
        for name, header in phases.items():
            row[name] = float(headers[header]) if headers.get(header) else None
        if row['client_ms'] is None and headers.get('x-render-elapsed-ms'):
            row['client_ms'] = float(headers['x-render-elapsed-ms'])
        row['outside_capture_ms'] = elapsed-row['client_ms'] if row['client_ms'] is not None else None
        result['warmups' if warm else 'rows'].append(row)
        if args.save_frame and not warm: pathlib.Path(args.save_frame).write_bytes(payload)
        return row
    routes = ['direct','proxy'] if args.routes=='both' else [args.routes]
    shaders = [False,True] if args.shaders=='both' else [args.shaders=='on']
    for shader in shaders:
        for route in routes:
            for size in ['225','450','alternating']:
                for scenario, times in scenarios.items():
                    frame(route,shader,size,scenario,0,times[0],warm=True)
                    rows = [frame(route,shader,size,scenario,i,ms) for i,ms in enumerate(times)]
                    means = {}
                    for key in ['elapsed_ms','transfer_ms','outside_capture_ms',*phases]:
                        values = [r[key] for r in rows if r[key] is not None]
                        means[key] = statistics.mean(values) if values else None
                    means.update(route=route,shaders=shader,size=size,scenario=scenario,max_ms=max(r['elapsed_ms'] for r in rows))
                    result['summary'].append(means)
                    print(f'{route} shaders={shader} h={size} {scenario}: {means["elapsed_ms"]:.1f} ms, jump={means["jump_ms"]}, frames={means["wait_frames"]}',flush=True)
                    pathlib.Path(args.output).write_text(json.dumps(result,indent=2))

if __name__=='__main__': main()
