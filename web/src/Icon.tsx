const paths: Record<string,string> = {
  papers:"M5 2h9l5 5v15H5zM14 2v6h5M8 12h8M8 16h8",
  library:'M3 3h4v18H3zM10 3h4v18h-4zM16 4l3-1 4 17-3 1z',
  research:'M9 3h6m-5 0v7L4.5 19A1.35 1.35 0 0 0 5.7 21h12.6a1.35 1.35 0 0 0 1.2-2L14 10V3M8 14q2-1.3 4 0t4 0',
  factors:'M12 3 2 8l10 5 10-5-10-5ZM2 12l10 5 10-5M2 16l10 5 10-5',
  backtests:'M4 7a9 9 0 1 1-.5 9M4 2v5h5M12 7v5l3.5 2',
  performance:'M3 3v17h18M6 15l5-6 4 3 6-8M16 4h5v5',
  settings:'M10 2h4l.6 2.4 2 .9 2.2-1.1 2.1 3.6-1.8 1.8.2 2.4 2 1.6-1.4 4-2.7-.2-1.6 1.4-.1 2.6h-7l-.1-2.6-1.6-1.4-2.7.2-1.4-4 2-1.6.2-2.4-1.8-1.8 2.1-3.6 2.2 1.1 2-.9.6-2.4ZM15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0Z',
  search:'M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 1 1 13 0ZM15.5 15.5 21 21',
  filter:'M3 5h18l-7 8v6l-4 2v-8z',chevron:'m9 5 7 7-7 7',left:'m14 5-7 7 7 7',down:'m5 9 7 7 7-7',
  arrow:'M4 12h16m-7-7 7 7-7 7',download:'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
  external:'M14 4h6v6m0-6L10 14M9 4H4v16h16v-5',close:'M6 6l12 12M6 18 18 6',check:'m4 12 5 5L20 6',
  refresh:'M20 10a8.2 8.2 0 0 0-14-3L4 9m0-5v5h5m-5 5a8.2 8.2 0 0 0 14 3l2-2m0 5v-5h-5',
  copy:'M8 8h12v13H8zM4 16H3V3h12v1',clock:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7v5l3 2',
  code:'m7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16',review:'M4 4h16v13H9l-5 4zM8 9h8m-8 4h5',
  chart:'M4 19v-7m5 7V5m6 14V9m5 10V3',calendar:'M3 5h18v16H3zM3 10h18M8 3v4m8-4v4',
  plus:'M4 12h16m-8-8v16',trash:'M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
  eye:'M2 12q10-15 20 0-10 15-20 0ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z',
  info:'M21 12a9 9 0 1 0-18 0 9 9 0 1 0 18 0Zm-9-4v.1m0 3v5',menu:'M3 6h18M3 12h18M3 18h18',
  list:'M9 6h12M9 12h12M9 18h12M3 6h1M3 12h1M3 18h1',
  globe:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM2 12h20M12 2c-6 5-6 15 0 20 6-5 6-15 0-20Z',
  alert:'M11 4q1-2 2 0l9 15q.7 1.2-1 1.2H3Q1.3 20 2 19zM12 10v3m0 3v.2',
};
export function Icon({name,size=18}:{name:string;size?:number}) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className="icon" aria-hidden="true">
    <path d={paths[name==='layers'?'factors':name]}/>
  </svg>;
}
