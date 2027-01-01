import {lazy,Suspense,useEffect, useState} from 'react'
import {createRoot} from 'react-dom/client'
import {BriefcaseBusiness, BookOpen, ChartNoAxesCombined, Globe2, History, LineChart, Layers3, LayoutGrid, Settings as Gear} from 'lucide-react'
import {language, link, route, translate, type Language, type PageProps} from './client'
import {LanguageContext} from './shared'
import logo from './logo.svg'
import './app.css'
import {Research} from './Research'
const NativeStudy=lazy(()=>import('./NativeStudy').then(m=>({default:m.NativeStudy})))
const Papers=lazy(()=>import('./Papers').then(m=>({default:m.Papers})))
const Performance=lazy(()=>import('./Performance').then(m=>({default:m.Performance})))
const Reviews=lazy(()=>import('./review-pages').then(m=>({default:m.Reviews})))
const Settings=lazy(()=>import('./Settings').then(m=>({default:m.Settings})))

const languageKey = 'alphazonai.language'
function initialLanguage() {
  let saved = null
  try { saved = localStorage.getItem(languageKey) } catch { /* Storage is optional. */ }
  return language(saved, navigator.language)
}

function Screen(props: PageProps) {
  switch (props.parts[0]) {
    case 'backtests':
    case 'research': if (props.parts[1]) return <NativeStudy {...props}/>; break
    case 'papers': return <Papers {...props}/>
    case 'performance': return <Performance {...props}/>
    case 'reviews': return <Reviews {...props}/>
    case 'settings': return <Settings {...props}/>
  }
  return <Research {...props}/>
}

function App() {
  const [lang, setLang] = useState<Language>(initialLanguage)
  const [hash, setHash] = useState(location.hash)
  const page = route(hash)
  const t = translate(lang)
  const items = [
    ['research', t('研究台','Workspace'), LayoutGrid],
    ['backtests', t('回测','Backtests'), LineChart],
    ['signals', t('信号库','Signals'), Layers3],
    ['portfolios', t('组合库','Portfolios'), BriefcaseBusiness],
    ['papers', t('资料库','Library'), BookOpen],
    ['performance', t('表现','Performance'), ChartNoAxesCombined],
    ['reviews', t('复盘','Reviews'), History],
  ] as const
  const [section, subpage] = page.parts
  const signalPage = (section === 'research' && page.query.get('from') === 'signals') ||
    (section === 'new' && ['generate','import'].includes(subpage))
  const active = signalPage || section === 'factors' ? 'signals' : section === 'new' ? (subpage === 'replay' ? 'backtests' : 'research') : section
  const settings = t('设置','Settings')
  const title = active === 'settings' ? settings : items.find(([key]) => key === active)?.[1]
  useEffect(() => {
    document.documentElement.lang = lang
    document.title = title ? title + ' · AlphaZonai' : 'AlphaZonai'
  }, [lang, title])
  useEffect(() => {
    function navigate() {
      setHash(location.hash)
      window.scrollTo(0, 0)
    }
    window.addEventListener('hashchange', navigate)
    return () => window.removeEventListener('hashchange', navigate)
  }, [])
  function switchLanguage() {
    const next = lang === 'en' ? 'zh-CN' : 'en'
    setLang(next)
    try { localStorage.setItem(languageKey, next) } catch { /* Keep the in-memory choice. */ }
  }
  return <LanguageContext.Provider value={lang}>
    <header className="site-header">
      <div className="site-bar">
        <a className="brand" href={link('research')}><img src={logo} alt="" width="37" height="37"/>AlphaZonai</a>
        <nav aria-label={t('导航','Navigation')} className="site-nav">
          {items.map(([route, label, Icon]) =>
            <a key={route} href={link(route)} aria-current={active === route ? 'page' : undefined}>
              <Icon size={18} strokeWidth={1.8}/>{label}
            </a>
          )}
        </nav>
        <div className="site-tools">
          <button type="button" className="lang-btn" onClick={switchLanguage} aria-label={t('Switch to English','切换到中文')}>
            <Globe2 size={18}/>{t('EN','中文')}
          </button>
          <a className="icon-btn" aria-current={active === 'settings' ? 'page' : undefined}
            href={link('settings')} aria-label={settings} title={settings}><Gear size={20}/></a>
        </div>
      </div>
    </header>
    <main><Suspense fallback={<div role="status">…</div>}><Screen {...page} key={section==='signals' ? section : page.parts.join('/')}/></Suspense></main>
  </LanguageContext.Provider>
}

createRoot(document.getElementById('root')!).render(<App/>)
