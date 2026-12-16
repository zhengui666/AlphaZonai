import {useLayoutEffect, useRef} from 'react'
import {ArrowUpRight, GitFork} from 'lucide-react'
import {link} from './client'
import {useLang} from './shared'
import {lineage, type Factors} from './lineageLayout'
import './lineage.css'

export function Lineage({items, id}: {items: Factors; id?: string}) {
  const {t} = useLang()
  const focus = items.find(f => f.id === id) ?? items.find(f => f.parents.length) ?? items[0]
  const graph = lineage(items, focus.id)
  const view = useRef<HTMLDivElement>(null)
  const current = graph.nodes.get(focus.id)!
  useLayoutEffect(() => {
    const el = view.current!
    el.scrollLeft = current.x + 100 - el.clientWidth/2
    el.scrollTop = current.y + 42 - el.clientHeight/2
  }, [current.x, current.y])
  const labels = {
    seed:t('初创','Seed'), mutate:t('变异','Mutate'), crossover:t('交叉','Crossover'),
    improve:t('改进','Improve'), import:t('导入','Import'),
  }
  return <section className="panel lineage">
    <div className="split">
      <h2 className="row"><GitFork size={19}/>{t('因子血缘图谱','Factor lineage')}</h2>
      <span className="muted small">{t('关联信号','Signals in family')} · {graph.nodes.size}</span>
    </div>
    <div className="lineage-view" ref={view}>
      <div style={{width:graph.width,height:graph.height}}>
        <svg width={graph.width} height={graph.height} aria-hidden="true">
          {[...graph.nodes.values()].map(({factor,x,y}) => factor.parents.map(id => {
            const parent = graph.nodes.get(id)
            if (!parent) return null
            const start = parent.x + 200, top = parent.y + 42, end = y + 42
            const path = x-start > 48
              ? `M${start} ${top} h24 V-8 H${x-24} V${end} H${x}`
              : `M${start} ${top} C${start+30} ${top},${x-30} ${end},${x} ${end}`
            return <path key={id} d={path}
              stroke={id===focus.id || factor===focus ? 'var(--accent)' : 'var(--muted)'}/>
          }))}
        </svg>
        {[...graph.nodes.values()].map(({factor,x,y}) =>
          <a key={factor.id} href={link('signals',factor.id)} style={{left:x,top:y}}
            title={factor.title ?? factor.id} aria-current={factor===focus ? 'true' : undefined}>
            <small>G{factor.generation} · {labels[factor.operator]} · {factor.id.slice(0,8)}</small>
            <strong>{factor.title || factor.id}</strong>
          </a>)}
      </div>
    </div>
    <div className="row small">
      <a href={link('research',focus.id)+'?from=signals'}>{focus.title || focus.id} <ArrowUpRight size={14}/></a>
      {!focus.skill && focus.action==='generate' && <span className="badge">{t('推断算子','Inferred operator')}</span>}
      {focus.repairOf && <a href={link('signals',focus.repairOf)}>{t('修订自','Repaired from')} · {focus.repairOf.slice(0,8)} ↗</a>}
      {focus.skill && <code>Skill · {focus.skill}</code>}
      {focus.researchId && <a href={link('research',focus.researchId)}>{t('来源研究','Source study')} ↗</a>}
      {focus.feedback.map((key,i) => <a key={key} href={link('backtests',key)}>{t('回测反馈','Feedback')} {i+1} ↗</a>)}
      <span className="muted">{t('回测','Backtests')} · {focus.replays.length}</span>
    </div>
  </section>
}
