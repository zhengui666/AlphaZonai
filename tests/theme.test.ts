import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';

const script=readFileSync(new URL('../web/theme.js',import.meta.url),'utf8');

function page(storage:Map<string,string>, dark:boolean, storageBlocked=false) {
  const dataset:{theme?:string}={};
  const choice=new EventTarget() as EventTarget & {value:string};
  const system=new EventTarget() as EventTarget & {matches:boolean};
  const document=Object.assign(new EventTarget(), {
    documentElement:{dataset},getElementById:(id:string)=>id==='theme'?choice:null,
  });
  system.matches=dark;
  runInNewContext(script,{
    document,window:{matchMedia:(query:string)=>{
      assert.equal(query,'(prefers-color-scheme: dark)');
      return system;
    }},
    localStorage:{
      getItem:(key:string)=>{if(storageBlocked)throw Error();return storage.get(key);},
      setItem:(key:string,value:string)=>{if(storageBlocked)throw Error();storage.set(key,value);},
    },
  });
  const firstPaint=dataset.theme;
  document.dispatchEvent(new Event('DOMContentLoaded'));
  return {
    firstPaint,dataset,choice,
    select:(mode:string)=>{choice.value=mode;choice.dispatchEvent(new Event('change'));},
    changeSystem:(dark:boolean)=>{system.matches=dark;system.dispatchEvent(new Event('change'));},
  };
}

test('appearance follows the system, respects an explicit choice, and persists before first paint',()=>{
  const storage=new Map<string,string>();
  const view=page(storage,true);
  assert.equal(view.firstPaint,'dark');
  assert.equal(view.choice.value,'system');
  view.changeSystem(false);
  assert.equal(view.dataset.theme,'light');
  view.select('dark');
  assert.equal(view.dataset.theme,'dark');
  const reopened=page(storage,false);
  assert.equal(reopened.firstPaint,'dark');
  assert.equal(reopened.choice.value,'dark');
  reopened.changeSystem(true);
  reopened.select('light');
  assert.equal(reopened.dataset.theme,'light');
  reopened.changeSystem(false);
  reopened.changeSystem(true);
  assert.equal(reopened.dataset.theme,'light');
  reopened.select('system');
  assert.equal(reopened.dataset.theme,'dark');
  assert.equal(page(storage,false).firstPaint,'light');
});

test('invalid or inaccessible saved preference falls back without disabling the control',()=>{
  const storage=new Map([['alpha.theme','unsupported']]);
  assert.equal(page(storage,true).choice.value,'system');
  const view=page(storage,true,true);
  assert.equal(view.firstPaint,'dark');
  view.select('light');
  assert.equal(view.dataset.theme,'light');
});
