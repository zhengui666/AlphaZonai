#!/usr/bin/env python3
"""Read back the generated site; verify static links, edition and CLI coverage."""
import json
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote, urlsplit

root=Path(__file__).resolve().parent/'dist'
class Page(HTMLParser):
    def __init__(self):
        super().__init__(); self.links=[]; self.ids=set(); self.headings=0; self.current=0; self.text=[]
    def handle_starttag(self, tag, attrs):
        a=dict(attrs)
        if a.get('id'):
            assert a['id'] not in self.ids, ('duplicate id',a['id'])
            self.ids.add(a['id'])
        if tag=='h1':self.headings+=1
        if tag=='a' and a.get('aria-current')=='page':self.current+=1
        for key in ('href','src'):
            if key in a:self.links.append(a[key])
    def handle_data(self,d):self.text.append(d)

files={}; failures=[]
for path in root.rglob('*.html'):
    obj=Page(); obj.feed(path.read_text()); files[path]=obj
    assert obj.headings==1,(path,obj.headings)
    if path.name!='404.html':assert obj.current==1,(path,obj.current)

def resolve(page, link):
    u=urlsplit(link)
    if u.scheme or u.netloc:return None,None
    p=unquote(u.path)
    file=(root/p.lstrip('/')) if p.startswith('/') else (page.parent/p if p else page)
    if p.endswith('/') or file.is_dir():file=file/'index.html'
    return file.resolve(),unquote(u.fragment)

for path,p in files.items():
    for href in p.links:
        target,anchor=resolve(path,href)
        if target is None:continue
        if not target.exists():failures.append((str(path.relative_to(root)),href,'missing path'));continue
        if anchor and target in files and anchor not in files[target].ids: failures.append((str(path.relative_to(root)),href,'missing anchor'))
assert not failures,failures
s=json.loads((root/'contract.json').read_text());assert s['contract']==4
index=json.loads((root/'search.json').read_text());assert len(index)==30,len(index)
assert len(files)==31,len(files)
for lang in ('en','zh'):
    slug='/zh/cli/' if lang=='zh' else '/cli/'; cli=next(x for x in index if x['url']==slug)
    for name in s['commands']:assert name in cli['text'],('missing CLI command',lang,name)
    assert sum(x['lang']==lang for x in index)==15
assert 'alphazonai.pages.dev' in (root/'sitemap.xml').read_text()
assert not any('{{VERSION}}' in p.read_text() or '{{REVISION}}' in p.read_text() or '{{SOURCE_REVISION}}' in p.read_text() for p in files)
print(f'PASS · {len(files)-1} docs pages, {len(s["commands"])} CLI commands, bilingual navigation, static assets and anchors.')
