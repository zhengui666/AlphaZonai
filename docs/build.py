#!/usr/bin/env python3
"""Build a self-contained documentation site from public release source."""
import argparse
import html
import json
import pathlib
import re
import shutil
import subprocess
from html.parser import HTMLParser
import markdown

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parent
BASE = 'https://alphazonai.pages.dev'
REPO = 'https://github.com/zhengui666/AlphaZonai'
PAGES = [
    ('index', 'Overview', '项目概览', 'Start', '开始'),
    ('quickstart', 'Quickstart', '快速上手', 'Start', '开始'),
    ('installation', 'Installation & deployment', '安装与部署', 'Start', '开始'),
    ('architecture', 'Architecture', '系统架构', 'Concepts', '核心概念'),
    ('configuration', 'Configuration', '实例配置', 'Concepts', '核心概念'),
    ('data', 'Historical data & targets', '历史数据与目标', 'Concepts', '核心概念'),
    ('research', 'Research workflow', '研究工作流', 'Research', '研究'),
    ('factors', 'Factor authoring & lineage', '因子编写与血缘', 'Research', '研究'),
    ('portfolio', 'Portfolio research', '组合研究', 'Research', '研究'),
    ('backtesting', 'Native replay & execution', '原生回放与执行', 'Research', '研究'),
    ('performance', 'Performance & review', '绩效与复盘', 'Use & operate', '使用与运维'),
    ('cli', 'CLI reference', 'CLI 命令参考', 'Use & operate', '使用与运维'),
    ('api', 'HTTP API reference', 'HTTP API 参考', 'Use & operate', '使用与运维'),
    ('operations', 'Operations & troubleshooting', '运维与故障排除', 'Use & operate', '使用与运维'),
    ('contributing', 'Contributing & releases', '参与贡献与发行', 'Use & operate', '使用与运维'),
]

E = html.escape

def link(lang, slug):
    return ('/zh/' if lang == 'zh' else '/') + ('' if slug == 'index' else slug + '/')

class Text(HTMLParser):
    def __init__(self):
        super().__init__(); self.parts=[]
    def handle_data(self, data): self.parts.append(data)

def render_markdown(value):
    md=markdown.Markdown(extensions=['fenced_code','tables','toc','attr_list'],extension_configs={'toc':{'permalink':True}})
    out=md.convert(value)
    return out, md.toc_tokens

def title_and_intro(raw):
    title=next(x[2:] for x in raw.splitlines() if x.startswith('# '))
    match=re.search(r'^# .+\n\s*([^\n]+)',raw,re.M)
    return title,(match.group(1) if match else title)[:230]

def cmd_reference(schema, lang):
    zh=lang=='zh'; chunks=[f'\n## {"全局参数" if zh else "Global options"}\n',
        '| Option | Type | Description |\n|---|---|---|']
    def row(opt, v):
        choices='; '+', '.join(map(str,v['enum'])) if v.get('enum') else ''
        limits=''
        if 'min' in v: limits+='; min '+str(v['min'])
        if 'max' in v: limits+='; max '+str(v['max'])
        description=v["description"].replace("|", "\\|")
        return f'| `--{opt}` | `{v["type"]}` | {description}{choices}{limits} |'
    chunks.extend(row(k,v) for k,v in schema['globalOptions'].items())
    for name, c in schema['commands'].items():
        chunks.append(f'\n## `{name}`\n\n{c["description"]}\n')
        if c.get('method'):chunks.append(f'`{c["method"]} {c["path"]}` · `{c.get("auth","none")}`\n')
        options=c.get('options',{})
        if options:
            flags=' '.join('--'+k+('' if v['type']=='boolean' else ' '+v['type'].upper()) for k,v in options.items() if v.get('required'))
            chunks.append(f'```sh\nalphazonai {name} {flags}\n```\n')
            chunks.append('| Option | Required | Type | Description |\n|---|---|---|---|')
            for opt,v in options.items():
                line=row(opt,v).split(' | '); line.insert(1, 'yes' if v.get('required') else 'no'); chunks.append(' | '.join(line))
    return '\n'.join(chunks)+'\n'

def api_reference(schema, lang):
    lines=['\n## '+('端点与命令映射' if lang=='zh' else 'Endpoint and command mapping'),'\n| Method | Path | CLI command | Auth |\n|---|---|---|---|']
    for name,v in schema['commands'].items():
        if v.get('method'):lines.append(f'| `{v["method"]}` | `{v["path"]}` | `{name}` | `{v.get("auth","none")}` |')
    return '\n'.join(lines)+'\n'

def toc_tree(tokens):
    return ''.join(f'<a href="#{E(t["id"],quote=True)}" class="toc-level-{t["level"]}">{E(t["name"])}</a>'+toc_tree(t['children']) for t in tokens if t['level']>=2) if not any(t['level']==1 for t in tokens) else ''.join(toc_tree(t['children']) if t['level']==1 else f'<a href="#{E(t["id"],quote=True)}">{E(t["name"])}</a>'+toc_tree(t['children']) for t in tokens)

def build(out):
    pkg=json.loads((ROOT/'package.json').read_text()); version=pkg['version']
    # The CLI schema is a pure local command; no service or credentials are used.
    schema=json.loads(subprocess.check_output(['node',str(ROOT/'cli/alphazonai.mjs'),'schema'],cwd=ROOT))['data']
    revision=subprocess.check_output(['git','rev-parse','HEAD'],cwd=ROOT,text=True).strip()
    if out.exists():shutil.rmtree(out)
    out.mkdir(parents=True); shutil.copytree(HERE/'assets',out/'assets'); shutil.copyfile(ROOT/'web/src/logo.svg',out/'assets/logo.svg')
    index=[]; urls=[]
    for lang in ('en','zh'):
        zh=lang=='zh'; prefix=2 if zh else 1; sibling='en' if zh else 'zh'
        for i,p in enumerate(PAGES):
            slug=p[0]; src=HERE/'content'/lang/(slug+'.md'); raw=src.read_text(encoding='utf-8').replace('{{VERSION}}',version).replace('{{REVISION}}',revision[:12]).replace('{{SOURCE_REVISION}}',revision); title,intro=title_and_intro(raw)
            if slug=='cli': raw+=cmd_reference(schema,lang)
            if slug=='api': raw+=api_reference(schema,lang)
            raw=raw.replace('{{VERSION}}',version).replace('{{REVISION}}',revision[:12]).replace('{{SOURCE_REVISION}}',revision)
            body,toc=render_markdown(raw); extractor=Text(); extractor.feed(body)
            path=link(lang,slug); urls.append(path); index.append({'lang':lang,'url':path,'title':title,'description':intro,'text':' '.join(extractor.parts)[:50000]})
            groups={}
            for row in PAGES:groups.setdefault(row[4] if zh else row[3],[]).append(row)
            nav=''.join(f'<div class="nav-group"><h3>{E(group)}</h3>'+''.join(f'<a {"aria-current=page" if row[0]==slug else ""} href="{link(lang,row[0])}">{E(row[prefix])}</a>' for row in rows)+'</div>' for group,rows in groups.items())
            toc_html=toc_tree(toc)
            prev=f'<a href="{link(lang,PAGES[i-1][0])}"><span>{"上一页" if zh else "Previous"}</span>{E(PAGES[i-1][prefix])}</a>' if i else '<span></span>'
            next_=f'<a href="{link(lang,PAGES[i+1][0])}"><span>{"下一页" if zh else "Next"}</span>{E(PAGES[i+1][prefix])} →</a>' if i+1<len(PAGES) else ''
            translation='English' if zh else '简体中文'; locale='zh-Hans' if zh else 'en'; search='搜索文档…' if zh else 'Search documentation…'
            page=f'''<!doctype html><html lang="{locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="description" content="{E(intro)}"><meta name="theme-color" content="#f7f4ee"><link rel="canonical" href="{BASE}{path}"><link rel="alternate" hreflang="{'en' if zh else 'zh-Hans'}" href="{BASE}{link(sibling,slug)}"><meta property="og:title" content="{E(title)} · AlphaZonai"><meta property="og:description" content="{E(intro)}"><title>{E(title)} · AlphaZonai</title><link rel="icon" href="/assets/logo.svg" type="image/svg+xml"><link rel="stylesheet" href="/assets/style.css"><script src="/assets/app.js" defer></script></head><body data-lang="{lang}"><a class="skip" href="#content">{'跳至正文' if zh else 'Skip to content'}</a><header class="top"><button id="menu" class="icon mobile" aria-label="{'菜单' if zh else 'Menu'}" aria-expanded="false" aria-controls="sidenav"><span>☰</span></button><a href="{link(lang,'index')}" class="brand"><img src="/assets/logo.svg" alt="" width="30" height="30"><strong>AlphaZonai</strong><span class="brand-separator"></span><span class="brand-docs">{'文档' if zh else 'Docs'}</span></a><div class="head-actions"><button id="search-open" class="search-trigger" aria-label="{search}"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/></svg><span>{search}</span><kbd>⌘ K</kbd></button><a href="{link(sibling,slug)}" class="language" hreflang="{'en' if zh else 'zh-Hans'}">{translation}</a><button id="theme" class="icon" aria-label="{'切换主题' if zh else 'Toggle theme'}" title="{'切换主题' if zh else 'Toggle theme'}">◐</button><a class="github" href="{REPO}" aria-label="GitHub">GitHub ↗</a></div></header><div class="layout"><aside id="sidenav" class="sidebar"><div class="edition"><span class="status-dot"></span><strong>v{version} · main</strong><a href="{REPO}/releases/tag/v{version}">{'发行记录' if zh else 'Release notes'} ↗</a></div><nav aria-label="{'文档导航' if zh else 'Documentation'}">{nav}</nav><div class="side-footer">MIT · <a href="{REPO}">{'源代码' if zh else 'Source code'}</a></div></aside><main id="content" tabindex="-1"><div class="crumb"><a href="{link(lang,'index')}">{'文档' if zh else 'Docs'}</a> / {E(p[4] if zh else p[3])}</div><article>{body}</article><div class="page-next">{prev}{next_}</div><footer><a href="{REPO}/issues">{'反馈文档问题' if zh else 'Report a documentation issue'} ↗</a><span>v{version} · {revision[:7]} · MIT</span></footer></main><aside class="right"><p>{'本页目录' if zh else 'On this page'}</p><nav aria-label="{'本页目录' if zh else 'On this page'}">{toc_html}</nav><a class="source-link" href="{REPO}/blob/main/docs/content/{lang}/{slug}.md">{'编辑此页' if zh else 'Edit this page'} ↗</a></aside></div><dialog id="search" aria-label="{search}"><div class="search-top"><input type="search" id="query" autocomplete="off" placeholder="{search}" aria-label="{search}"><button id="search-close" type="button" aria-label="Close">Esc</button></div><div id="results" aria-live="polite"></div></dialog></body></html>'''
            dest=out/path.strip('/')/'index.html'; dest.parent.mkdir(parents=True,exist_ok=True);dest.write_text(page,encoding='utf-8')
    (out/'search.json').write_text(json.dumps(index,ensure_ascii=False,separators=(',',':')),encoding='utf-8')
    (out/'contract.json').write_text(json.dumps(schema,ensure_ascii=False,indent=2),encoding='utf-8')
    (out/'robots.txt').write_text(f'User-agent: *\nAllow: /\nSitemap: {BASE}/sitemap.xml\n')
    (out/'sitemap.xml').write_text('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'+''.join(f'<url><loc>{BASE}{p}</loc></url>' for p in urls)+'</urlset>')
    (out/'_headers').write_text('/*\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: strict-origin-when-cross-origin\n  X-Frame-Options: SAMEORIGIN\n/assets/*\n  Cache-Control: public, max-age=3600\n')
    (out/'404.html').write_text('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/assets/style.css"><title>Page not found · AlphaZonai</title></head><body><main><h1>Page not found</h1><p><a href="/">Documentation home</a> · <a href="/zh/">中文文档</a></p></main></body></html>')
    print(f'Built {len(urls)} pages · v{version} · contract {schema["contract"]} · {out}')

if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('--output',type=pathlib.Path,default=HERE/'dist');args=parser.parse_args();output=args.output.resolve();assert output!=ROOT and output!=HERE and output!=pathlib.Path('/');build(output)
