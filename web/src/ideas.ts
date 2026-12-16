import {translate, type Language} from './client.ts'

export function signalSettings(minutes = 30) {
  const minute = 60_000_000_000
  return {offset_ns: 30*minute, horizon_ns: minutes*minute, max_age_ns: minute}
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
