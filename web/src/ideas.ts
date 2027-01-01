import {translate, type Language} from './client.ts'

const second = 1_000_000_000, minute = 60*second

export function signalSettings(minutes?:number, sampled=false):Record<string,number|null> {
  const interval=sampled ? minute : second
  return {offset_ns:sampled ? minute : 0, horizon_ns:minutes===undefined ? interval : minutes*minute,
    max_age_ns:interval, interval_ns:interval, top:null}
}

export function signalFields(lang: Language) {
  const t = translate(lang)
  return [
    {key:'offset_ns', label:t('首次决策时间','First decision'), scale:minute, required:true},
    {key:'horizon_ns', label:t('观察时长','Observation horizon'), scale:second, min:1, required:true},
    {key:'max_age_ns', label:t('报价有效期','Maximum quote age'), scale:second, min:0, required:true},
    {key:'top', label:t('选取数量','Top picks'), scale:1, min:1},
    {key:'min_names', label:t('最少标的数','Minimum instruments'), scale:1, min:1},
    {key:'interval_ns', label:t('决策间隔','Decision interval'), scale:second, min:0},
    {key:'end_buffer_ns', label:t('收盘前预留时间','Buffer before close'), scale:second, min:0},
  ].map(field=>({...field, unit:field.scale===minute ? t('分钟','min') : field.scale===second ? t('秒','s') : ''}))
}

export function jsonOnlyField(config:Record<string,unknown>, fields:ReturnType<typeof signalFields>) {
  return fields.find(({key,min})=>{
    const value = config[key]
    if (value===undefined || key==='top' && value===null) return false
    return typeof value!=='number' || !Number.isSafeInteger(value) || (min!==undefined && value<min)
  })?.key
}

export function signalValue(key:string, value:number, lang:Language) {
  const t = translate(lang)
  if (!key.endsWith('_ns')) return String(value)
  if (key==='interval_ns' && value===0) return t('每日一次','Once per session')
  if (key==='offset_ns' && value===0) return t('开盘时','At open')
  const n = Math.abs(value)
  const duration = n && n%minute===0 ? n/minute+t(' 分钟',' min')
    : n%second===0 ? n/second+t(' 秒',' s') : n%1e6===0 ? n/1e6+' ms' : n+' ns'
  if (key==='offset_ns') return value<0 ? t('收盘前 '+duration, duration+' before close')
    : t('开盘后 '+duration, duration+' after open')
  return value<0 ? '−'+duration : duration
}

export function templates(lang: Language) {
  const t = translate(lang)
  return [
    {
      id:'momentum', title:t('追踪涨势','Rising stocks'), query:'intraday stock momentum',
      brief:t('开盘后涨得快的股票，接下来 30 分钟还会涨吗？',
        'Do stocks that rise quickly after opening keep climbing for the next 30 minutes?'),
      minutes:30,
    },
    {
      id:'rebound', title:t('寻找反弹','Price rebounds'), query:'intraday stock reversal',
      brief:t('开盘后跌幅较大的股票，接下来 15 分钟会反弹吗？',
        'Do stocks that drop sharply after opening bounce back over the next 15 minutes?'),
      minutes:15,
    },
    {
      id:'volume', title:t('成交放量','Volume spikes'), query:'stock trading volume returns',
      brief:t('开盘后成交量突然放大的股票，接下来 60 分钟表现如何？',
        'How do stocks perform over the next 60 minutes after a spike in trading volume?'),
      minutes:60,
    },
    {
      id:'steady', title:t('稳健选股','Steady stocks'), query:'low volatility stocks',
      brief:t('开盘后波动较小的股票，接下来 60 分钟是否更抗跌？',
        'Do stocks with smaller price swings after the open fall less over the next 60 minutes?'),
      minutes:60,
    },
    {
      id:'breakout', title:t('突破高点','New highs'), query:'stock price breakout intraday',
      brief:t('股价突破开盘后的高点，接下来 15 分钟还会涨吗？',
        'After a stock breaks its opening high, does the price keep rising for the next 15 minutes?'),
      minutes:15,
    },
    {
      id:'spread', title:t('买卖价差','Price gaps'), query:'intraday stock bid ask spread liquidity',
      brief:t('买卖报价越来越接近的股票，接下来 30 分钟表现如何？',
        'How do stocks perform over the next 30 minutes when the gap between buy and sell quotes narrows?'),
      minutes:30,
    },
  ]
}
