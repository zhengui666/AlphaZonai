type Point = {time:string; pnl:string}

export function curveGeometry(curve:Point[]) {
  const points = curve.map(p => ({...p, at:Date.parse(p.time), value:Number(p.pnl)}))
    .filter(p => Number.isFinite(p.at) && Number.isFinite(p.value))
    .sort((a,b) => a.at - b.at)
  if (!points.length) return null
  let min = points[0].value, max = min
  for (const {value} of points) {
    min = Math.min(min,value)
    max = Math.max(max,value)
  }
  const first = points[0].at, span = points[points.length-1].at - first
  const x = (i:number) => span ? (points[i].at-first)/span :
    points.length === 1 ? 0.5 : i/(points.length-1)
  const y = (i:number) => max === min ? 0.5 : (max-points[i].value)/(max-min)
  const nearest = (fraction:number) => {
    let lo = 0, hi = points.length-1
    while (lo < hi) {
      const mid = Math.floor((lo+hi)/2)
      if (x(mid) <= fraction) lo = mid+1
      else hi = mid
    }
    return lo && fraction-x(lo-1) < x(lo)-fraction ? lo-1 : lo
  }
  // Keep both extremes in each horizontal bucket even on long histories.
  let path = ''
  const append = (i:number) => {
    path += (path ? 'L' : 'M') + (x(i)*1000).toFixed(2) + ' ' + (y(i)*200).toFixed(2)
  }
  for (let i=0; i<points.length;) {
    const column = Math.floor(x(i)*1000)
    let low = i, high = i, j = i+1
    while (j<points.length && Math.floor(x(j)*1000) === column) {
      if (points[j].value < points[low].value) low = j
      if (points[j].value > points[high].value) high = j
      j++
    }
    append(i)
    for (const k of [Math.min(low,high),Math.max(low,high)]) if (k>i && k<j-1) append(k)
    if (j-1 !== i) append(j-1)
    i = j
  }
  return {points,min,max,x,y,path,nearest}
}
