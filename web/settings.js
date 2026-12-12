const $=id=>document.getElementById(id);
const modelKey=m=>m.connection+':'+(m.id||m.model);
const connectionName=connection=>connection==='chatgpt'?'ChatGPT':connection==='api-key'?'OpenAI API':connection;

export function modelUsageSummary(models,locale){
  const count=new Intl.NumberFormat(locale);
  const format=value=>Number.isFinite(value)?count.format(value):'—';
  const entries=Object.entries(models).sort(([a,left],[b,right])=>(right.totalTokens??-1)-(left.totalTokens??-1)||a.localeCompare(b));
  const totalTokens=entries.reduce((total,[,usage])=>total+(usage.totalTokens??0),0);
  const rows=entries.map(([key,usage])=>{
    const [connection,...model]=key.split('/');
    const tokens=[usage.inputTokens,usage.cachedInputTokens,usage.cacheWriteInputTokens,usage.outputTokens,usage.reasoningOutputTokens,usage.totalTokens];
    return [model.join('/'),connectionName(connection),...tokens.map(format),'—'];
  });
  const incomplete=entries.some(([,usage])=>usage.incomplete||!Number.isFinite(usage.totalTokens));
  return {total:incomplete&&!totalTokens?'—':format(totalTokens),rows,incomplete};
}

export function settingsPatch(previous,values,token,clearToken){
  const patch={};
  for(const [key,value] of Object.entries(values)){
    if(key==='factorSources'){
      const sources=settingsPatch(previous[key]??{},value);
      if(Object.keys(sources).length)patch[key]=sources;
    }else if(JSON.stringify(value)!==JSON.stringify(previous[key])){
      patch[key]=value;
      if(key==='targets')patch.targetsRevision=previous.targetsRevision;
    }
  }
  if(token&&(clearToken||token.value.trim()))patch[token.name]=clearToken?'':token.value;
  return patch;
}

export function changedTargets(before,after){
  const byId=list=>new Map(list.map(item=>[item.id,JSON.stringify(item)]));
  const a=byId(before),b=byId(after);
  return [...new Set([...a.keys(),...b.keys()])].filter(id=>a.get(id)!==b.get(id));
}

export function initTargetAudit(fields,saved,key){
  const input=fields[key];
  const previous=fields.role.onchange;
  input.checked=saved===true;
  if(saved!==undefined)input.dataset.saved='';
  function update(){
    input.disabled=fields.role.value==='deploy';
    input.closest('label').hidden=input.disabled;
  }
  update();
  fields.role.onchange=()=>{previous?.();update();};
}

export const initTargetCashAudit=(fields,saved)=>initTargetAudit(fields,saved,'requireCashAudit');

export function targetValues(row){
  const f=row.elements,kind=f.kind.value;
  const roles=f.role.value==='both'?['backtest','deploy']:[f.role.value];
  const target={id:f.id.value,label:f.label.value,kind,roles};
  if(kind==='local')target.profile=f.profile.value;
  else {target.alias=f.alias.value;target.sshConfig=f.sshConfig.value;}
  if(f.marketContext.value)target.marketContext=f.marketContext.value;
  for(const key of ['requireCashAudit','requireSessionAudit']){
    const audit=f[key];
    if(audit&&(audit.checked||Object.hasOwn(audit.dataset,'saved')))target[key]=audit.checked;
  }
  return target;
}

export function settingsPage({t,makeOption,table,api,updateTargets}){
  const keyForm=$('modelKeyForm'),modelForm=$('modelDefaultsForm'),modelFields=modelForm.elements;
  const forms={nautilus:$('nautilusForm'),review:$('reviewForm'),data:$('dataForm')};
  const initial={},nav=$('settingsNav').querySelectorAll('a');
  let section,settings,poll,usage,usageController,visit=0,modelRequest=0;

  function message(id,code,isError=false){
    const el=$(id);
    el.hidden=!code;el.className=isError?'problem':'subtle';
    el.dataset.i=code||'';el.textContent=code?t(code):'';
  }
  function panels(){
    for(const a of nav){
      const name=a.hash.split('/')[1]||'model',active=name===section;
      if(active)a.setAttribute('aria-current','page');else a.removeAttribute('aria-current');
      $('settings-'+name).hidden=!active||!settings?.writable;
    }
  }
  function addTarget(value={}){
    const row=$('targetTemplate').content.firstElementChild.cloneNode(true),f=row.elements;
    for(const el of row.querySelectorAll('[data-i]'))el.textContent=t(el.dataset.i);
    for(const name of ['id','label','kind','profile','alias','sshConfig','marketContext']){
      if(value[name]!==undefined)f[name].value=value[name];
    }
    if(value.roles)f.role.value=value.roles.includes('backtest')&&value.roles.includes('deploy')?'both':value.roles[0];
    initTargetCashAudit(f,value.requireCashAudit);
    initTargetAudit(f,value.requireSessionAudit,'requireSessionAudit');
    function showConnection(){
      for(const name of ['profile','alias','sshConfig']){
        const hidden=name==='profile'?f.kind.value!=='local':f.kind.value!=='ssh';
        f[name].disabled=hidden;f[name].closest('label').hidden=hidden;
      }
    }
    showConnection();f.kind.onchange=showConnection;
    row.querySelector('button').onclick=()=>{row.remove();$('addTarget').focus();};
    $('targetList').append(row);
    return row;
  }
  $('addTarget').onclick=()=>addTarget().elements.id.focus();
  function values(name){
    const f=forms[name].elements;
    if(name==='nautilus')return {python:f.python.value,targets:Array.from($('targetList').children,targetValues),
      targetsRevision:settings.nautilus.targetsRevision};
    if(name==='review')return {enabled:f.enabled.checked,time:f.time.value,language:f.language.value,objective:f.objective.value};
    const sourceLines=field=>field.value.split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
    return {catalog:f.catalog.value,stateDir:f.stateDir.value,host:f.host.value,port:f.port.valueAsNumber,
      factorSources:{local:sourceLines(f.localManifests),public:sourceLines(f.publicManifests)},
      accessTeam:f.accessTeam.value.trim(),accessAud:f.accessAud.value.trim()};
  }
  function tokenLabel(name){
    const form=forms[name],token=form.querySelector('input[type=password]');
    const configured=settings[name][token.name+'Configured'];
    token.placeholder=t(configured?'tokenSaved':'tokenUnset');
    form.elements.clearToken.closest('label').hidden=!configured;
  }
  function fillForm(name){
    const form=forms[name],saved=settings[name];
    form.reset();
    for(const [key,value] of Object.entries(saved)){
      const field=form.elements.namedItem(key);
      if(!field)continue;
      if(field.type==='checkbox')field.checked=value;else field.value=value;
    }
    if(name==='nautilus'){
      $('targetList').replaceChildren();saved.targets.forEach(addTarget);updateTargets(saved.targets);
    }
    if(name==='data'){
      form.elements.localManifests.value=(saved.factorSources?.local??[]).join('\n');
      form.elements.publicManifests.value=(saved.factorSources?.public??[]).join('\n');
    }
    const token=form.querySelector('input[type=password]');
    if(token){
      form.elements.clearToken.checked=false;token.value='';token.disabled=false;tokenLabel(name);
    }
    initial[name]=values(name);
  }
  function optionLabel(kind,value){
    const key=kind+'_'+value;
    return t(key)===key?value:t(key);
  }
  function modelOptions(preference){
    const f=modelFields;
    const current=settings.model.models.find(m=>modelKey(m)===f.model.value);
    const levels=current?.efforts??(preference?.effort?[preference.effort]:[]);
    const serviceTiers=current?.serviceTiers??(preference?.serviceTier?[preference.serviceTier]:[]);
    const effort=preference?preference.effort??current?.defaultEffort:f.effort.value,serviceTier=preference?preference.serviceTier:f.serviceTier.value;
    f.effort.replaceChildren(...levels.map(level=>makeOption(level,optionLabel('effort',level))));
    f.effort.disabled=!current||f.inherit.checked;
    if(levels.includes(effort))f.effort.value=effort;
    const defaultLabel=current?.defaultServiceTier?t('serviceDefault')+' · '+optionLabel('serviceTier',current.defaultServiceTier):t('serviceDefault');
    f.serviceTier.replaceChildren(makeOption('',current||preference?.model?defaultLabel:'—'),...serviceTiers.map(tier=>makeOption(tier,optionLabel('serviceTier',tier))));
    if(serviceTiers.includes(serviceTier))f.serviceTier.value=serviceTier;
    f.serviceTier.disabled=!current||!serviceTiers.length||f.inherit.checked;
    modelForm.querySelector('[type=submit]').disabled=!current&&!f.inherit.checked;
  }
  function showProfile(preferSaved){
    const {defaults,profiles,models}=settings.model,f=modelFields,select=f.model;
    const saved=(f.inherit.checked?null:profiles?.[f.profile.value])??defaults;
    const key=saved&&modelKey(saved),old=select.value;
    const useSaved=preferSaved||f.inherit.checked||!models.some(m=>modelKey(m)===old);
    select.replaceChildren(...models.map(m=>makeOption(modelKey(m),(m.name||m.id)+' / '+connectionName(m.connection))));
    if(useSaved&&saved&&!models.some(m=>modelKey(m)===key)){
      const option=makeOption(key,saved.model+' / '+connectionName(saved.connection)+' · '+t('MODEL_UNKNOWN'));
      option.disabled=true;select.prepend(option);
    }else if(!models.length||f.inherit.checked&&!saved){
      select.prepend(makeOption('',t(f.inherit.checked&&!saved?'noDefaultModel':'noAvailableModels')));
      select.value='';
    }
    if(useSaved&&saved)select.value=key;
    if(!useSaved)select.value=old;
    select.disabled=f.inherit.checked||!models.length;
    modelOptions(useSaved?saved??{}:undefined);
  }
  function showModel(preferSaved){
    const model=settings.model,login=model.chatGPT,f=modelFields,profile=f.profile.value;
    f.inherit.closest('label').hidden=!profile;
    if(preferSaved)f.inherit.checked=Boolean(profile&&!model.profiles?.[profile]);
    showProfile(preferSaved);
    $('modelConnection').textContent=t(model.connected?'connectionOn':'connectionOff');
    $('modelConnection').classList.toggle('is-connected',model.connected);
    $('disconnectModel').disabled=!model.connected;
    const pending=['starting','waiting'].includes(login?.status),code=login?.status==='waiting'?login.code:'';
    $('chatGPTStart').hidden=pending||model.chatGPTConnected;
    $('chatGPTCancel').hidden=!pending;$('chatGPTDisconnect').hidden=!model.chatGPTConnected;
    $('chatGPTStatus').textContent=t(model.chatGPTConnected?'connectionOn':pending?'signInPending':login?.status==='failed'?'chatGPTFailed':'connectionOff');
    $('chatGPTStatus').classList.toggle('is-connected',model.chatGPTConnected);
    $('chatGPTDevice').hidden=!code;$('chatGPTCode').textContent=code;
    if(code)$('chatGPTLink').href=login.url;else $('chatGPTLink').removeAttribute('href');
    clearTimeout(poll);
    if(pending&&section==='model')poll=setTimeout(()=>refreshModel(false),2500);
  }
  async function refreshModel(preferSaved){
    const request=++modelRequest;
    try{
      const result=await api('/settings');
      if(request!==modelRequest||section!=='model')return;
      settings.model=result.model;showModel(preferSaved);
    }catch(e){if(request===modelRequest)message('settingsFeedback',e.message,true);}
  }

  function showUsage(){
    const {total,rows,incomplete}=modelUsageSummary(usage,document.documentElement.lang);
    $('modelUsageTokens').textContent=total;
    $('modelUsageSummary').hidden=false;
    const detail=$('modelUsageTable');
    detail.hidden=!rows.length;
    if(rows.length){
      const headers=['model','usageConnection','usageInput','usageCacheRead','usageCacheWrite','usageOutput','usageReasoning','usageTotal','usageCost'].map(t);
      detail.replaceChildren(table(headers,rows));
    }else detail.replaceChildren();
    message('modelUsageNotice',incomplete?'usageIncomplete':rows.length?null:'usageEmpty');
  }

  async function refreshUsage(){
    if(section!=='model'||!settings?.writable)return;
    usageController?.abort();
    const controller=new AbortController(),button=$('refreshUsage');
    usageController=controller;
    usage=undefined;
    button.disabled=true;
    $('modelUsageSummary').hidden=$('modelUsageTable').hidden=true;
    message('modelUsageNotice','loading');
    void api('/runtime',undefined,controller.signal).then(runtime=>{
      if(!controller.signal.aborted)$('codexRuntime').textContent='Codex · '+runtime.version;
    }).catch(()=>{if(!controller.signal.aborted)$('codexRuntime').textContent=t('runtimeUnavailable');});
    try{
      const result=await api('/settings/model/usage',undefined,controller.signal);
      if(controller.signal.aborted)return;
      usage=result.models;
      showUsage();
    }catch(e){
      if(!controller.signal.aborted)
        message('modelUsageNotice',e.message==='SETTINGS_ACCESS'?'SETTINGS_ACCESS':'usageFailed',true);
    }finally{
      if(usageController===controller){button.disabled=false;usageController=undefined;}
    }
  }

  async function save(name,body){
    const pane=$('settings-'+name),current=visit;
    if(!settings?.writable||pane.inert)return;
    pane.inert=true;message('settingsFeedback','settingsSaving');
    if(name==='model'){++modelRequest;clearTimeout(poll);}
    try{
      const result=await api('/settings/'+name,body);
      if(current!==visit)return;
      settings[name]=result[name];
      const choiceSaved=['set-default','set-profile','clear-profile'].includes(body.action);
      if(name==='model')showModel(choiceSaved);else fillForm(name);
      if(section===name)message('settingsFeedback',name!=='model'||choiceSaved?'settingsSaved':null);
    }catch(e){
      if(current!==visit||section!==name)return;
      message('settingsFeedback',e.message,true);
      if(e.message==='TARGETS_CHANGED'){
        const latest=await api('/settings').catch(()=>null);
        if(current!==visit||section!==name||!latest?.writable)return;
        const changed=changedTargets(settings.nautilus.targets,latest.nautilus.targets);
        const reload=document.createElement('button');
        reload.type='button';reload.textContent=t('reloadTargets');
        reload.onclick=()=>{
          settings.nautilus=latest.nautilus;
          fillForm('nautilus');
          message('settingsFeedback');
        };
        $('settingsFeedback').append(' '+changed.join(', ')+' ',reload);
      }else if(Array.isArray(e.params?.available)){
        $('settingsFeedback').append(' '+e.params.available.map(value=>optionLabel(e.field,value)).join(', '));
      }
    }
    finally{pane.inert=false;}
  }
  keyForm.onsubmit=e=>{
    e.preventDefault();
    const key=keyForm.elements.key.value;keyForm.elements.key.value='';
    void save('model',{action:'connect-api-key',key});
  };
  for(const [id,action] of [['disconnectModel','disconnect-api-key'],['chatGPTStart','start-chatgpt-login'],['chatGPTCancel','cancel-chatgpt-login'],['chatGPTDisconnect','disconnect-chatgpt']]){
    $(id).onclick=()=>save('model',{action});
  }
  $('refreshModels').onclick=()=>refreshModel(true);
  $('refreshUsage').onclick=refreshUsage;
  modelFields.profile.onchange=()=>showModel(true);
  modelFields.inherit.onchange=()=>showProfile(true);
  modelFields.model.onchange=()=>modelOptions({});
  modelForm.onsubmit=e=>{
    e.preventDefault();
    const f=modelFields,profile=f.profile.value;
    if(profile&&f.inherit.checked)return void save('model',{action:'clear-profile',profile});
    const selected=settings.model.models.find(m=>modelKey(m)===f.model.value);
    if(selected)void save('model',{...(profile?{action:'set-profile',profile}:{action:'set-default'}),
      model:selected.id,connection:selected.connection,effort:f.effort.value,serviceTier:f.serviceTier.value||null});
  };
  for(const [name,form] of Object.entries(forms)){
    const token=form.querySelector('input[type=password]'),clear=form.elements.clearToken;
    if(clear)clear.onchange=()=>{token.disabled=clear.checked;};
    form.onsubmit=e=>{
      e.preventDefault();
      const patch=settingsPatch(initial[name],values(name),token,clear?.checked);
      if(Object.keys(patch).length)void save(name,patch);else message('settingsFeedback','settingsSaved');
    };
  }
  return {
    async open(name){
      const entering=!section;
      section=name;panels();message('settingsFeedback');clearTimeout(poll);
      if(section!=='model')usageController?.abort();
      if(!entering&&settings){
        if(settings.writable&&section==='model'){showModel(false);void refreshUsage();}
        return;
      }
      const current=++visit;message('settingsNotice','loading');
      try{
        const result=await api('/settings');
        if(current!==visit)return;
        settings=result;
        message('settingsNotice',settings.writable?null:'SETTINGS_ACCESS');
        if(settings.writable){
          keyForm.elements.key.value='';showModel(true);
          for(const group of Object.keys(forms))fillForm(group);
        }
        panels();
        if(settings.writable&&section==='model')void refreshUsage();
      }catch(e){if(current===visit)message('settingsNotice',e.message,true);}
    },
    close(){
      if(!section)return;
      section=settings=usage=undefined;++visit;++modelRequest;usageController?.abort();clearTimeout(poll);
    },
    localize(){
      if(!settings?.writable)return;
      showModel(false);tokenLabel('nautilus');tokenLabel('data');
      if(section==='model'&&usage)showUsage();
    },
  };
}
