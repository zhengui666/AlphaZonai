import {setTimeout as delay} from 'node:timers/promises';
export async function until(check:()=>boolean|Promise<boolean>){
  const signal=AbortSignal.timeout(5_000);
  while(!await check())await delay(5,undefined,{signal});
}
