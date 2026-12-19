export const maxTranslationTexts=64;
export const maxTranslationChars=16_000;

type Language='zh-CN'|'en';
const literal=/⟨[^⟩]+⟩|\[[\w-]{16}\]|```[\s\S]*?```|`[^`\n]*`|https?:\/\/[^\s)\]，。！？；]+|\{[\w.]+\}|\b[\da-fA-F]{8}(?:-[\da-fA-F]{4}){3}-[\da-fA-F]{12}\b/;
const identifier=/\b(?:[A-Za-z_][\w-]*\/)+[\w-]+|\b\w*_\w+\b|\b[A-Za-z]+-?\d[\w-]*\b|\b[A-Z]?[a-z]+[A-Z][A-Za-z]*\b|\b[A-Za-z]+\.[A-Za-z]\w*\b/;
const amount=/\d{4}-\d{2}-\d{2}|\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?|[+\-−]?\d+\/[1-9]\d*(?!\d|\.\d|[eE][+\-]?\d)|[+\-−]?[$€£]?(?:(?:\d[\d,]*\d|\d)(?:\.\d+|\.(?=[eE][+\-]?\d))?|\.\d+)(?:[eE][+\-]?\d+)?(?:%|°[CF]|\s*(?:ms|ns|bps?)\b)?|\p{Nd}+/u;
const label=/(?<![A-Z] )\b[A-Z]{2,}\b(?! [A-Z]{2})|\[|\]/;
const link=/\[([^\]\n]+)\](\((?:[^()\\\n]|\\.|\([^()\n]*\))*\))/;
const fixed=new RegExp([link,literal,identifier,amount,label].map(pattern=>pattern.source).join('|'),'gu');

export function needsTranslation(text:string,language:Language){
  let foreignLink=false;
  const prose=text.replace(fixed,(_,caption)=>{
    if(caption&&needsTranslation(caption,language))foreignLink=true;
    return ' ';
  });
  if(foreignLink)return true;
  // An isolated mathematical symbol such as β or Δ does not change the language.
  if(/\p{L}{2}/u.test(prose.replace(/[\p{Script=Han}\p{Script=Latin}]/gu,' ')))return true;
  const han=/\p{Script=Han}/u;
  if(language==='en')return han.test(prose);
  return prose.split(/[，；。！？：—–\n]|[.!?:;]\s|\s-\s/).some(line=>!han.test(line)&&/\p{Script=Latin}{2}/u.test(line));
}

// Distinct slots keep each value attached to its clause when translation changes word order.
const slot=/⟨[a-z]+\d+⟩/g;
// The displayed number already carries its own sign, including on cache hits.
const slots=(text:string)=>text.match(/(?:[+\-−＋－]\s*(?=⟨(?:percent|money|value)))?⟨[a-z]+\d+⟩/g)
  ?.map(s=>s.replace(/\s/g,'')).sort().join('');
// Source numbers and literals are already in slots. Any left in the reply are new.
const unmasked=new RegExp(literal.source+'|\\p{Nd}','u');
export function validTranslation(texts:string[],sources:string[]){
  return Array.isArray(texts)&&texts.length===sources.length&&texts.every((text,i)=>
    typeof text==='string'&&text.trim()&&slots(text)===slots(sources[i])&&!unmasked.test(text.replace(slot,'')));
}

export function translationPlan({language,texts}:{language:Language;texts:string[]}){
  const masked=new Set<string>();
  type Render=(words:Map<string,string>)=>string;
  function prepare(text:string):Render{
    if(!needsTranslation(text,language))return ()=>text;
    const heading=text.match(/^\s*\p{L}[\p{L} \t_-]*[:：](?!\/)[ \t]*/u)?.[0];
    const prefix=heading&&!needsTranslation(heading,language)?heading:'';
    const values=new Map<string,Render>();
    const source=text.slice(prefix.length).replace(fixed,(value,caption,target)=>{
      const type=caption||literal.test(value)||identifier.exec(value)?.index===0?'text':/[$€£]/.test(value)?'money':
        value.endsWith('%')?'percent':/\p{Nd}/u.test(value)?'value':'term';
      const key='⟨'+type+values.size+'⟩';
      // A translated link may move as a unit, but its delimiters and target never move separately.
      if(caption){
        const title=prepare(caption);
        values.set(key,words=>'['+title(words)+']'+target);
      }else values.set(key,()=>value);
      return key;
    });
    if(needsTranslation(source,language))masked.add(source);
    return words=>prefix+(words.get(source)??source).replace(slot,key=>values.get(key)!(words));
  }
  const rows=texts.map(prepare);
  const prompt={language,texts:[...masked]};
  function restore(reply:{texts:string[]}){
    if(!validTranslation(reply?.texts,prompt.texts))throw Error('MODEL_FORMAT');
    const words=new Map(prompt.texts.map((source,i)=>[source,reply.texts[i]]));
    return {texts:rows.map(render=>render(words))};
  }
  return {prompt,restore};
}
