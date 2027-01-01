import {spawn,execFileSync} from 'node:child_process';
import {existsSync,mkdirSync,chmodSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import pkg from '../../package.json' with {type:'json'};

export type NativeConnection='chatgpt'|'api-key';
export type Connection=NativeConnection|`provider:${string}`;

const disabled=['shell_tool','shell_snapshot','unified_exec','view_image','image_generation','browser_use',
  'computer_use','multi_agent_v2','apps','plugins','code_mode','memories',
  'hooks','goals','unbounded_connection_retries','skill_mcp_dependency_install'];

export function isolatedCommand(state:string,connection:Connection){
  if(!['chatgpt','api-key'].includes(connection))throw new Error('Unknown Codex connection');
  const arch=process.arch==='arm64'?'aarch64':'x86_64';
  const binary=resolve(import.meta.dirname,'../../node_modules/@openai/codex-linux-'+process.arch,
    'vendor',arch+'-unknown-linux-musl/bin/codex');
  const home=resolve(state,'codex',connection);
  mkdirSync(home,{recursive:true,mode:0o700});
  chmodSync(home,0o700);
  writeFileSync(resolve(home,'config.toml'),`approval_policy = "never"
sandbox_mode = "read-only"
web_search = "disabled"
cli_auth_credentials_store = "file"
forced_login_method = "${connection==='chatgpt'?'chatgpt':'api'}"
project_doc_max_bytes = 0
check_for_update_on_startup = false

[agents]
enabled = false

[features]
skip_host_skill_discovery = true
${disabled.map(key=>key+' = false').join('\n')}
`,{mode:0o600});
  // Codex resolves its executable through this link. A nested container cannot mount procfs.
  const args=['--die-with-parent','--new-session','--unshare-all','--share-net','--cap-drop','ALL',
    '--ro-bind',binary+'-code-mode-host','/bin/codex-code-mode-host',
    '--ro-bind',binary,'/bin/codex','--bind',home,'/codex','--tmpfs','/tmp','--dev','/dev','--symlink','/bin/codex','/proc/self/exe',
    '--dir','/workspace','--chdir','/workspace','--clearenv','--setenv','PATH','/bin','--setenv','HOME','/codex',
    '--setenv','CODEX_HOME','/codex','--setenv','SSL_CERT_FILE','/etc/ssl/certs/ca-certificates.crt'];
  for(const path of ['/etc/ssl/certs/ca-certificates.crt','/etc/resolv.conf','/etc/hosts'])args.push('--ro-bind',path,path);
  let version:string;
  try{
    version=execFileSync('bwrap',[...args,'/bin/codex','--version'],{encoding:'utf8',timeout:10000,stdio:'pipe'}).trim();
  }catch{
    if(!existsSync(binary)||!existsSync(binary+'-code-mode-host'))throw Error('CODEX_BINARY_UNAVAILABLE');
    throw Error('SANDBOX_UNAVAILABLE');
  }
  if(version!=='codex-cli '+pkg.dependencies['@openai/codex'])throw Error('CODEX_BINARY_UNAVAILABLE');
  return [...args,'/bin/codex','app-server','--listen','stdio://','--strict-config'];
}

export function startCodex(state:string,connection:Connection){
  return spawn('bwrap',isolatedCommand(state,connection),{env:{PATH:'/usr/bin:/bin'}});
}
