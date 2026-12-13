import {useEffect, useLayoutEffect, useState} from 'react';
import {createRoot} from 'react-dom/client';
import './app.css';
import {Icon, LanguageContext, language, link, route, translate, type Language} from './shared.tsx';
import Research from './Research.tsx';
import Factors from './Factors.tsx';
import Backtests from './Backtests.tsx';
import Performance from './Performance.tsx';
import Settings from './Settings.tsx';
import logo from './logo.svg';

const pages = {
  research: [Research, '研究', 'Research'],
  factors: [Factors, '因子库', 'Factors'],
  backtests: [Backtests, '回测', 'Backtests'],
  performance: [Performance, '绩效', 'Performance'],
  settings: [Settings, '设置', 'Settings'],
} as const;
const languageKey = 'az.workbench.language';
const initialHash = location.hash || link('research');
const positions = new Map<string,number>();
history.scrollRestoration = 'manual';
history.replaceState({workbench:true},'',initialHash);

function useLocation() {
  const [hash,setHash] = useState(initialHash);
  useEffect(() => {
    function move() {
      const next = location.hash || link('research');
      positions.set(hash,scrollY);
      if (!history.state?.workbench) {
        history.replaceState({workbench:true,previous:hash},'');
        positions.delete(next);
      }
      setHash(next);
    }
    window.addEventListener('hashchange',move);
    return () => window.removeEventListener('hashchange',move);
  }, [hash]);
  useLayoutEffect(()=>{
    const y = positions.get(hash) ?? 0;
    window.scrollTo(0,y);
    // Lists may be shorter than the saved position until the response arrives.
    const observer = new ResizeObserver(()=>{
      if (document.documentElement.scrollHeight - innerHeight >= y) {
        window.scrollTo(0,y);
        observer.disconnect();
      }
    });
    if (scrollY < y) observer.observe(document.body);
    return () => observer.disconnect();
  },[hash]);
  return route(hash);
}

function App() {
  const [lang,setLang] = useState<Language>(()=>language(localStorage.getItem(languageKey),navigator.language));
  const t=translate(lang);
  const props=useLocation();
  const key=props.parts[0];
  const section = key==='evaluations' ? 'factors' : key==='reviews' ? 'performance'
    : Object.hasOwn(pages,key) ? key as keyof typeof pages : 'research';
  const [Page,zh,en] = pages[section];
  useLayoutEffect(()=>{
    document.documentElement.lang=lang;
    document.title=t(zh,en)+' · AlphaZonai';
    localStorage.setItem(languageKey,lang);
  },[lang,zh,en]);
  const next = t('English','简体中文');
  return <LanguageContext.Provider value={lang}>
    <a className="skip" href="#content" onClick={e=>{e.preventDefault();document.querySelector('main')?.focus();}}>
      {t('跳到主要内容','Skip to content')}
    </a>
    <header className="mast">
      <div className="mast-inner">
        <a href={link('research')} className="wordmark"><img src={logo} alt="" width="31" height="31"/>AlphaZonai</a>
        <nav aria-label={t('主导航','Main navigation')}>
          {Object.entries(pages).map(([id,[,cn,english]])=>
            <a key={id} href={link(id)} aria-current={section===id?'page':undefined}>
              <Icon name={id}/>{t(cn,english)}
            </a>)}
        </nav>
        <span className="timezone">UTC+8</span>
        <button className="locale ghost" onClick={()=>setLang(lang==='en'?'zh-CN':'en')} aria-label={next}>
          <Icon name="globe" size={16}/>{t('EN','中文')}
        </button>
      </div>
    </header>
    <main id="content" tabIndex={-1}><Page {...props}/></main>
  </LanguageContext.Provider>;
}
createRoot(document.getElementById('root')!).render(<App/>);
