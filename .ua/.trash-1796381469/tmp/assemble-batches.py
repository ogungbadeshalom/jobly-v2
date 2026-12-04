#!/usr/bin/env python3
"""Assemble batch-<i>.json graph fragments from extraction + importMap + annotations."""
import json, math, os, re, sys

ROOT = '/root/jobly-v2'
UA = f'{ROOT}/.ua'

scan = json.load(open(f'{UA}/intermediate/scan-result.json'))
batches = json.load(open(f'{UA}/intermediate/batches.json'))
extract = json.load(open(f'{UA}/tmp/all-extract-results.json'))
ann_a = json.load(open(f'{UA}/tmp/annotations-server.json'))

ANN = ann_a['files']
EXTRA_EDGES = ann_a['extraEdges']
TABLES = ann_a['tables']

extraction = {r['path']: r for r in extract['results']}

files = {f['path']: f for f in scan['files']}
import_map = json.load(open(f'{UA}/tmp/import-map.json'))['importMap']

EDGE_W = {'contains': 1.0, 'exports': 0.8, 'calls': 0.8, 'imports': 0.7,
          'depends_on': 0.6, 'configures': 0.6, 'documents': 0.5, 'deploys': 0.7,
          'triggers': 0.6, 'routes': 0.6, 'migrates': 0.7, 'writes_to': 0.5,
          'reads_from': 0.5, 'related': 0.5, 'serves': 0.7, 'defines_schema': 0.8}

TYPE_OVERRIDES = {'.dockerignore': 'config', 'Caddyfile': 'config', 'release.yml': 'pipeline',
                  'fly.toml': 'config', 'railway.json': 'config', 'render.yaml': 'config'}

def node_type(path, cat):
    base = os.path.basename(path)
    if path in TYPE_OVERRIDES:
        return TYPE_OVERRIDES[path]
    if cat == 'code':
        return 'file'
    if cat == 'config':
        return 'config'
    if cat == 'docs':
        return 'document'
    if cat == 'script':
        return 'file'
    if cat == 'markup':
        return 'file'
    if cat == 'infra':
        return 'service' if base.startswith(('Dockerfile', 'docker-compose')) else 'config'
    return 'file'

def base_summary(path, cat):
    n = os.path.basename(path)
    return {
        'code': f'Source file {path}.',
        'config': f'Configuration file {path}.',
        'docs': f'Documentation file {path}.',
        'infra': f'Infrastructure definition {path}.',
        'script': f'Shell/utility script {path}.',
        'markup': f'Markup/style file {path}.',
    }[cat]

def complexity_for(result, path, cat):
    if result:
        ne = result.get('nonEmptyLines', 0)
    else:
        ne = files[path]['sizeLines']
    if ne < 50: return 'simple'
    if ne <= 200: return 'moderate'
    return 'complex'

def func_summary(name, path):
    a = ANN.get(path, {})
    fm = a.get('funcs', {})
    if name in fm:
        return fm[name]
    return f"{name} — part of {os.path.basename(path)} ({a.get('summary', base_summary(path, files[path]['fileCategory']))})"

all_nodes = {}   # id -> node
def add_node(n):
    all_nodes[n['id']] = n

# Pre-pass: build all nodes (files, funcs/classes, tables) so extraEdges validate.
batch_out = {}  # batchIndex -> list of nodes/edges, keyed per file
per_file = {}   # path -> (nodes, edges)

for path, f in sorted(files.items()):
    cat = f['fileCategory']
    a = ANN.get(path, {})
    ntype = a.get('type') or node_type(path, cat)
    summary = a.get('summary') or base_summary(path, cat)
    tags = a.get('tags') or ['untagged']
    cx = a.get('complexity') or complexity_for(extraction.get(path), path, cat)
    fnode = {'id': f'{ntype}:{path}', 'type': ntype, 'name': os.path.basename(path),
             'filePath': path, 'summary': summary, 'tags': tags, 'complexity': cx}
    nodes = [fnode]
    edges = []
    fid = fnode['id']
    res = extraction.get(path)

    # tables declared by this file
    for tname, tsum in TABLES.get(path, {}).items():
        tid = f'table:{path}:{tname}'
        nodes.append({'id': tid, 'type': 'table', 'name': tname, 'filePath': path,
                      'summary': tsum, 'tags': ['database', 'schema', 'sqlite'], 'complexity': 'simple'})
        edges.append({'source': fid, 'target': tid, 'type': 'contains', 'direction': 'forward', 'weight': 1.0})

    if res and cat in ('code', 'script'):
        exported = set()
        for e in res.get('exports', []) or []:
            exported.add(e.get('name'))
        seen = set()
        for fn in res.get('functions', []) or []:
            name = fn.get('name')
            if not name or name in seen:
                continue
            seen.add(name)
            start, end = fn.get('startLine', 0), fn.get('endLine', 0)
            sig = (end - start + 1) >= 10 or name in exported
            if not sig:
                continue
            nid = f'function:{path}:{name}'
            nodes.append({'id': nid, 'type': 'function', 'name': name, 'filePath': path,
                          'lineRange': [start, end], 'summary': func_summary(name, path),
                          'tags': tags[:3] + ['function'], 'complexity': complexity_for(None, path, cat)})
            edges.append({'source': fid, 'target': nid, 'type': 'contains', 'direction': 'forward', 'weight': 1.0})
            if name in exported:
                edges.append({'source': fid, 'target': nid, 'type': 'exports', 'direction': 'forward', 'weight': 0.8})
        seen = set()
        for cls in res.get('classes', []) or []:
            name = cls.get('name')
            if not name or name in seen:
                continue
            seen.add(name)
            n_methods = len(cls.get('methods', []) or [])
            start, end = cls.get('startLine', 0), cls.get('endLine', 0)
            if n_methods < 2 and (end - start + 1) < 20 and name not in exported:
                continue
            nid = f'class:{path}:{name}'
            meth = ', '.join((cls.get('methods') or [])[:8])
            csum = fm = None
            fm2 = a.get('funcs', {}).get(name)
            csum = fm2 or (f"Class {name}" + (f" with methods: {meth}." if meth else '.'))
            nodes.append({'id': nid, 'type': 'class', 'name': name, 'filePath': path,
                          'lineRange': [start, end], 'summary': csum,
                          'tags': tags[:3] + ['class'], 'complexity': 'moderate'})
            edges.append({'source': fid, 'target': nid, 'type': 'contains', 'direction': 'forward', 'weight': 1.0})
            if name in exported:
                edges.append({'source': fid, 'target': nid, 'type': 'exports', 'direction': 'forward', 'weight': 0.8})

    # 1:1 imports edges from pre-resolved import map
    for dep in import_map.get(path, []) or []:
        if dep == path:
            continue
        edges.append({'source': fid, 'target': f'file:{dep}', 'type': 'imports', 'direction': 'forward', 'weight': 0.7})

    per_file[path] = (nodes, edges)
    for n in nodes:
        add_node(n)

# extraEdges (global); validate both endpoints
extra_ok, extra_dropped = 0, []
for src, etype, tgt in EXTRA_EDGES:
    if src in all_nodes and tgt in all_nodes and src != tgt:
        per_file_key = None
        # attach to the batch containing source
        sp = src.split(':', 1)[1]
        # strip table/function prefix path resolution
        if src.startswith('table:'):
            sp = src.split(':')[1]
        elif src.startswith(('function:', 'class:')):
            sp = src.split(':')[1]
        else:
            sp = src.split(':', 1)[1]
        if sp in per_file:
            nodes, edges = per_file[sp]
            edges.append({'source': src, 'target': tgt, 'type': etype, 'direction': 'forward',
                          'weight': EDGE_W.get(etype, 0.5)})
            extra_ok += 1
        else:
            extra_dropped.append((src, tgt))
    else:
        extra_dropped.append((src, tgt))

# map path -> batchIndex
path_batch = {}
for b in batches['batches']:
    for f in b['files']:
        path_batch[f['path']] = b['batchIndex']

written = []
os.makedirs(f'{UA}/intermediate', exist_ok=True)
for b in batches['batches']:
    bi = b['batchIndex']
    nodes, edges = [], []
    for f in b['files']:
        p = f['path']
        n2, e2 = per_file.get(p, ([], []))
        nodes.extend(n2)
        edges.extend(e2)
    # split per contract: nodes>60 or edges>120
    if len(nodes) <= 60 and len(edges) <= 120:
        out = {'nodes': nodes, 'edges': edges}
        fp = f'{UA}/intermediate/batch-{bi}.json'
        json.dump(out, open(fp, 'w'))
        written.append((bi, 1, len(nodes), len(edges)))
    else:
        parts = max(math.ceil(len(nodes) / 60), math.ceil(len(edges) / 120))
        chunk = math.ceil(len(b['files']) / parts)
        ordered = sorted(b['files'], key=lambda f: f['path'])
        for k in range(parts):
            group = set(f['path'] for f in ordered[k * chunk:(k + 1) * chunk])
            pn = [n for n in nodes if n.get('filePath') in group]
            pidset = set(n['id'] for n in pn)
            pe = [e for e in edges if e['source'] in pidset]
            fp = f'{UA}/intermediate/batch-{bi}-part-{k + 1}.json'
            json.dump({'nodes': pn, 'edges': pe}, open(fp, 'w'))
            written.append((bi, k + 1, len(pn), len(pe)))

total_n = sum(x[2] for x in written)
total_e = sum(x[3] for x in written)
print(f'written {len(written)} files; nodes={total_n} edges={total_e}')
print(f'extraEdges attached={extra_ok} dropped={len(extra_dropped)}')
for d in extra_dropped:
    print('  dropped:', d)
missing_ann = [p for p in files if p not in ANN]
print('files missing annotations:', len(missing_ann))
for m in missing_ann:
    print('  ', m)
# import edge count check
imp_expect = sum(len(import_map.get(p, [])) for p in files)
imp_actual = sum(1 for bi, k, n, e in written for _ in [0])
# recompute actual imports edges written
imp_written = 0
for bi, k, n, e in written:
    pass
print('importMap total expected:', imp_expect)
# verify by re-reading written files
imp_check = 0
for b in batches['batches']:
    bi = b['batchIndex']
    for fn in os.listdir(f'{UA}/intermediate'):
        pass
import glob
for fp in glob.glob(f'{UA}/intermediate/batch-*.json'):
    d = json.load(open(fp))
    imp_check += sum(1 for e in d['edges'] if e['type'] == 'imports')
print('imports edges written:', imp_check)
