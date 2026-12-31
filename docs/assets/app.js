(() => {
  const html = document.documentElement, zh = document.body.dataset.lang === 'zh';
  try { const previous = localStorage.getItem('alphazonai-theme'); if (previous) html.dataset.theme = previous; } catch {}
  document.getElementById('theme').addEventListener('click', () => {
    const dark = html.dataset.theme ? html.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
    html.dataset.theme = dark ? 'light' : 'dark';
    try { localStorage.setItem('alphazonai-theme', html.dataset.theme); } catch {}
  });
  const menu = document.getElementById('menu'), nav = document.getElementById('sidenav');
  menu.addEventListener('click', () => menu.setAttribute('aria-expanded', String(nav.classList.toggle('open'))));
  nav.addEventListener('click', e => { if(e.target.closest('a')) { nav.classList.remove('open'); menu.setAttribute('aria-expanded','false'); }});
  for (const pre of document.querySelectorAll('article pre')) {
    const code = pre.querySelector('code'); if (!code) continue;
    const b = document.createElement('button'); b.className = 'copy'; b.type='button'; b.textContent=zh?'复制':'Copy';
    b.addEventListener('click', async () => { try { await navigator.clipboard.writeText(code.textContent); b.textContent=zh?'已复制':'Copied'; setTimeout(()=>b.textContent=zh?'复制':'Copy',1200); } catch { b.textContent=zh?'请手动复制':'Select to copy'; }}); pre.append(b);
  }
  const dialog = document.getElementById('search'), query = document.getElementById('query'), results = document.getElementById('results');
  let docs, fetchDocs;
  function open() { dialog.showModal(); query.value=''; results.replaceChildren(); query.focus(); load(); }
  function close() { dialog.close(); }
  function load() { if(!fetchDocs)fetchDocs=fetch('/search.json').then(r=>{if(!r.ok)throw Error('Search');return r.json();}).then(x=>docs=x.filter(p=>p.lang===document.body.dataset.lang)).catch(()=>{fetchDocs=null;docs=[];}); return fetchDocs.then(render); }
  function render() {
    const terms=query.value.toLowerCase().trim().split(/\s+/).filter(Boolean); results.replaceChildren();
    if(!docs?.length){ const p=document.createElement('p');p.textContent=zh?'搜索暂不可用，请使用左侧目录。':'Search is unavailable; use the navigation.';results.append(p);return; }
    const rank=docs.map(d=>{let score=terms.length?0:1;for(const t of terms){if(!`${d.title} ${d.text}`.toLowerCase().includes(t))return [d,0];score+=(d.title.toLowerCase().includes(t)?10:1);}return [d,score];}).filter(x=>x[1]>0).sort((a,b)=>b[1]-a[1]).slice(0,12);
    if(!rank.length){const p=document.createElement('p');p.textContent=zh?'没有找到匹配文档。':'No matching documentation.';results.append(p);return;}
    for(const [d] of rank){const a=document.createElement('a');a.href=d.url;const title=document.createElement('strong');title.textContent=d.title;const sub=document.createElement('small');sub.textContent=d.description;a.append(title,sub);results.append(a);}
  }
  document.getElementById('search-open').addEventListener('click', open);document.getElementById('search-close').addEventListener('click', close);query.addEventListener('input',()=>docs?render():load());
  query.addEventListener('keydown',e=>{if(e.key==='ArrowDown'){e.preventDefault();results.querySelector('a')?.focus();}if(e.key==='Enter')results.querySelector('a')?.click();});
  document.addEventListener('keydown', e=>{if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='k'){e.preventDefault();dialog.open?close():open();}});
  dialog.addEventListener('click',e=>{if(e.target===dialog)close();});
})();
