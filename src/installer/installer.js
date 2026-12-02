/* Version-independent NIGHTLINES installer. All progress is reported by the server on the same origin. */
import { initializePanelState } from '../core/storage.js';
import { fetchLatestBundle } from '../core/releases.js';
import { INSTALLER_HTML } from '../generated/installer-ui.js';

const API='https://api.cloudflare.com/client/v4';
const permissions=[['account_analytics','read'],['account_settings','read'],['workers_scripts','edit'],['workers_kv_storage','edit']].map(([key,type])=>({key,type}));
export const TOKEN_TEMPLATE='https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys='+encodeURIComponent(JSON.stringify(permissions))+'&accountId=*&name=NIGHTLINES%20Free%20Installer';
export const PAGES_TOKEN_TEMPLATE='https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys='+encodeURIComponent(JSON.stringify(permissions.map(p=>p.key==='workers_scripts'?{key:'page',type:'edit'}:p)))+'&accountId=*&name=NIGHTLINES%20Free%20Pages%20Installer';
const locks=new Set();
const escapeHTML=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const reply=(data,status=200)=>Response.json(data,{status,headers:{'cache-control':'no-store','x-content-type-options':'nosniff'}});

async function readInput(request){
  if(Number(request.headers.get('content-length'))>2048)throw Error('Permintaan terlalu besar.');
  const reader=request.body?.getReader();if(!reader)throw Error('Token belum dikirim.');
  const decoder=new TextDecoder();let body='',size=0;
  try{while(true){const part=await reader.read();if(part.done)break;size+=part.value.length;if(size>2048){await reader.cancel();throw Error('Permintaan terlalu besar.');}body+=decoder.decode(part.value,{stream:true});}body+=decoder.decode();}
  finally{reader.releaseLock();}
  let data;try{data=JSON.parse(body);}catch{throw Error('Format permintaan instalasi tidak valid.');}
  const token=String(data.token||'').trim();
  if(/^(?:gh[pousr]_|github_pat_)/.test(token))throw Error('Ini adalah token GitHub. Instalasi Worker memerlukan token API Cloudflare.');
  if(!/^[A-Za-z0-9_-]{20,512}$/.test(token))throw Error('Token Cloudflare tidak valid atau tidak lengkap.');
  const target=data.target===undefined?'workers':data.target;
  if(target!=='workers'&&target!=='pages')throw Error('Metode instalasi tidak valid.');
  return {token,target};
}
export async function runInstallation(initialToken,emit,apiBase=API,releaseOptions={},target='workers'){
  if(target!=='workers'&&target!=='pages')return {ok:false,error:'Metode instalasi tidak valid.'};
  const pages=target==='pages';
  let token=initialToken,account,namespace,script,uploaded=false,uploadAttempted=false,ownsLock=false,current='account',projectCreated=false,projectAttempted=false;
  let subdomain,origin;
  const stage=(step,state,message,percent)=>{current=step;emit({type:'stage',step,state,message,percent});};
  async function cf(path,method='GET',body,allowMissing=false){
    const headers={authorization:'Bearer '+token};
    if(body!==undefined&&!(body instanceof FormData)&&typeof body!=='string'){headers['content-type']='application/json';body=JSON.stringify(body);}
    let res;try{res=await fetch(apiBase+path,{method,headers,body,signal:AbortSignal.timeout(20000)});}
    catch(e){throw Error(e.name==='TimeoutError'||e.name==='AbortError'?'Waktu respons Cloudflare habis; periksa koneksi atau status layanan.':'Installer gagal terhubung ke API Cloudflare.');}
    const data=await res.json().catch(()=>null);
    if(allowMissing&&res.status===404)return null;
    if(!res.ok||!data||data.success!==true){
      const hints={401:'Token ditolak; masukkan token API Cloudflare yang valid dan aktif.',403:'Izin tidak mencukupi; periksa izin template metode pilihan dan cakupan akun.',429:'Kuota atau batas permintaan Cloudflare penuh; coba lagi beberapa saat lagi.'};
      const detail=(data?.errors||[]).slice(0,2).map(e=>String(e.code||'')+' '+String(e.message||'')).join(' · ').replaceAll(token,'[REDACTED]').slice(0,220);
      throw Error('Cloudflare HTTP '+res.status+' — '+(hints[res.status]||'Periksa izin, kuota, dan status akun.')+(detail?' ('+detail+')':''));
    }
    return data.result;
  }
  try{
    stage('account','running','Memeriksa token dan mengidentifikasi akun tujuan…',3);
    const accounts=await cf('/accounts?per_page=2');
    if(!Array.isArray(accounts)||accounts.length!==1)throw Error('Token harus dibatasi hanya ke satu akun; atur Account Resources pada token Anda.');
    account=accounts[0].id;
    if(locks.has(account))throw Error('Instalasi lain untuk akun ini sedang berlangsung; tunggu hingga selesai.');
    locks.add(account);ownsLock=true;
    if(!pages){
      subdomain=await cf(`/accounts/${account}/workers/subdomain`,'GET',undefined,true);
      if(!subdomain?.subdomain)subdomain=await cf(`/accounts/${account}/workers/subdomain`,'PUT',{subdomain:'nightlines-free-'+crypto.randomUUID().slice(0,8)});
      if(!/^[a-z0-9-]+$/.test(subdomain?.subdomain||''))throw Error('workers.dev belum aktif di akun ini; periksa status akun di dashboard Cloudflare.');
    }
    stage('account','done',pages?'Akun tujuan untuk proyek Pages berhasil diidentifikasi.':'Akun tujuan dan subdomain ditemukan; nama yang sudah ada tidak diubah.',14);
    stage('package','running','Mengunduh rilis terbaru dari repositori resmi…',16);
    const bundle=await fetchLatestBundle(message=>stage('package','running',message,20),releaseOptions);
    const source=bundle.source,installedVersion=bundle.version;
    stage('package','done','Versi '+installedVersion+' berhasil diunduh dari repositori resmi.',25);
    script='nightlines-free-'+crypto.randomUUID().replaceAll('-','').slice(0,12);
    stage('storage','running','Membuat namespace KV khusus untuk panel…',28);
    namespace=await cf(`/accounts/${account}/storage/kv/namespaces`,'POST',{title:script+'-kv'});
    stage('storage','done','Ruang penyimpanan KV baru berhasil dibuat.',38);
    stage('security','running','Membuat kata sandi admin dan menyimpan status awal sebelum publikasi…',40);
    const password=[...crypto.getRandomValues(new Uint8Array(24))].map(b=>b.toString(16).padStart(2,'0')).join('');
    const kv={get:async()=>null,put:async(key,value)=>{await cf(`/accounts/${account}/storage/kv/namespaces/${namespace.id}/values/${encodeURIComponent(key)}`,'PUT',value);},delete:async(key)=>{await cf(`/accounts/${account}/storage/kv/namespaces/${namespace.id}/values/${encodeURIComponent(key)}`,'DELETE',undefined,true);}};
    await initializePanelState({KV:kv},{password,firstUserName:'Admin NIGHTLINES Gratis',settings:pages?{tlsPorts:[443],earlyData:0,alpn:'http/1.1'}:undefined});
    stage('security','done','Akun admin dibuat; penyiapan publik pada panel terkunci otomatis.',50);
    if(pages){
      stage('worker','running','Membuat proyek Pages, menautkan KV, dan mengaktifkan kunci admin…',53);
      const config={compatibility_date:'2026-11-26',kv_namespaces:{KV:{namespace_id:namespace.id}},env_vars:{SETUP_LOCKED:{type:'plain_text',value:'true'}}};
      projectAttempted=true;
      const project=await cf(`/accounts/${account}/pages/projects`,'POST',{name:script,production_branch:'main',deployment_configs:{production:config,preview:config}});
      projectCreated=true;
      if(project.name!==script)throw Error('Nama proyek Pages pada respons API tidak valid.');
      // The standalone ESM includes its UI, so no static asset upload or external build service is needed.
      origin='https://'+script+'.pages.dev';
      stage('worker','done','Proyek Pages dibuat dan KV ditautkan: '+script,72);
      stage('publish','running','Mengunggah panel lengkap dalam mode Advanced ke Pages…',75);
      const form=new FormData();form.append('manifest','{}');form.append('branch','main');
      form.append('_worker.js',new Blob([source],{type:'application/javascript+module'}),'_worker.js');
      let deployment=await cf(`/accounts/${account}/pages/projects/${script}/deployments`,'POST',form);
      if(!/^[a-zA-Z0-9-]{1,100}$/.test(deployment?.id||''))throw Error('ID deployment Pages tidak diterima.');
      const deploymentID=deployment.id;
      for(let attempt=0;attempt<10;attempt++){
        const latest=deployment.latest_stage;
        if(latest?.status==='failure'||latest?.status==='canceled')throw Error('Publikasi Pages gagal; periksa izin dan log proyek.');
        if(latest?.name==='deploy'&&latest?.status==='success')break;
        stage('publish','running','Deployment Pages tercatat; menunggu layanan siap…',80);
        await new Promise(r=>setTimeout(r,1500));
        deployment=await cf(`/accounts/${account}/pages/projects/${script}/deployments/${deploymentID}`);
      }
      if(['failure','canceled'].includes(deployment.latest_stage?.status))throw Error('Publikasi Pages gagal.');
      stage('publish','done','Publikasi Pages selesai; alamat: '+script+'.pages.dev',87);
    }else{
    stage('worker','running','Mengunggah kode panel lengkap dan menautkan KV…',53);
    const form=new FormData();
    form.append('metadata',new Blob([JSON.stringify({main_module:'worker.js',compatibility_date:'2026-11-26',bindings:[{type:'kv_namespace',name:'KV',namespace_id:namespace.id},{type:'plain_text',name:'SETUP_LOCKED',text:'true'}]})],{type:'application/json'}));
    form.append('worker.js',new Blob([source],{type:'application/javascript+module'}),'worker.js');
    uploadAttempted=true;await cf(`/accounts/${account}/workers/scripts/${script}`,'PUT',form);uploaded=true;
    stage('worker','done','Worker terpasang: '+script,72);
    stage('publish','running','Mengaktifkan alamat publik workers.dev…',75);
    await cf(`/accounts/${account}/workers/scripts/${script}/subdomain`,'POST',{enabled:true,previews_enabled:false});
    stage('publish','done','Alamat publik panel telah diaktifkan.',87);
    origin=`https://${script}.${subdomain.subdomain}.workers.dev`;
    }
    stage('verify','running','Memverifikasi respons panel; propagasi KV atau DNS mungkin butuh beberapa detik…',90);
    let verified=false;
    for(let attempt=0;attempt<3;attempt++){
      try{const res=await fetch((apiBase===API?origin+'/health':apiBase+'/health')+'?_install='+crypto.randomUUID(),{cache:'no-store',signal:AbortSignal.timeout(3500)});const health=await res.json();if(res.ok&&health.ok===true&&health.version===installedVersion&&health.initialized===true){verified=true;break;}}catch{}
      if(attempt<2)await new Promise(r=>setTimeout(r,700));
    }
    const notice=verified?'Respons panel dan inisialisasi admin terverifikasi. Simpan kredensial login lalu ganti kata sandi setelah masuk.':'Instalasi dan aktivasi di Cloudflare selesai, namun verifikasi respons akhir belum diterima. Tunggu sebentar untuk propagasi KV dan DNS lalu buka alamat panel. Jangan ulangi instalasi.';
    stage('verify','done',verified?'Respons versi '+installedVersion+' dan admin terverifikasi.':'Instalasi tercatat; propagasi akhir masih menunggu verifikasi.',100);
    return {ok:true,url:origin+'/panel',password,verified,notice,version:installedVersion,target,sourceRef:bundle.ref,sourceURL:bundle.sourceURL,sha256:bundle.sha256};
  }catch(e){
    emit({type:'stage',step:current,state:'error',message:'Tahap ini gagal diselesaikan; memeriksa dan membersihkan resource baru…'});
    let cleanup='';
    if(pages&&projectCreated){
      try{await cf(`/accounts/${account}/pages/projects/${script}`,'DELETE',undefined,true);projectCreated=false;projectAttempted=false;}
      catch{uploaded=true;cleanup=` Pembersihan proyek Pages ${script} tidak terkonfirmasi; periksa proyek dan KV terkait di dashboard.`;}
    }else if(pages&&projectAttempted){
      // A timeout may have created a project: preserve its KV until the user checks the dashboard.
      uploaded=true;cleanup=` Status pembuatan proyek Pages ${script} belum pasti; periksa proyek dan KV instalasi ini di dashboard.`;
    }
    if(uploadAttempted){try{await cf(`/accounts/${account}/workers/scripts/${script}`,'DELETE',undefined,true);uploaded=false;}catch{uploaded=true;}}
    if(namespace&&account&&!uploaded){try{await cf(`/accounts/${account}/storage/kv/namespaces/${namespace.id}`,'DELETE',undefined,true);}catch{cleanup=` Periksa namespace KV ${script}-kv dari dashboard Cloudflare.`;}}
    if(uploaded&&!pages)cleanup=` Pembersihan Worker ${script} tidak terkonfirmasi; periksa Worker dan KV instalasi ini di dashboard sebelum mengulang.`;
    const error=String(e instanceof Error?e.message:'Kesalahan instalasi').replaceAll(token,'[REDACTED]')+cleanup;
    return {ok:false,error};
  }finally{if(ownsLock)locks.delete(account);token='';initialToken='';}
}
export default {
  async fetch(request,env={},ctx={}){
    const url=new URL(request.url);
    if(request.method==='GET'&&url.pathname==='/'){
      const nonce=crypto.randomUUID().replaceAll('-','');
      const html=INSTALLER_HTML.replaceAll('{{NONCE}}',nonce).replaceAll('{{TOKEN_TEMPLATE}}',escapeHTML(TOKEN_TEMPLATE)).replaceAll('{{PAGES_TOKEN_TEMPLATE}}',escapeHTML(PAGES_TOKEN_TEMPLATE));
      return new Response(html,{headers:{'content-type':'text/html; charset=utf-8','cache-control':'no-store','content-security-policy':`default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; font-src data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,'referrer-policy':'no-referrer','x-content-type-options':'nosniff'}});
    }
    if(request.method!=='POST'||url.pathname!=='/install')return reply({ok:false,error:'Rute instalasi tidak ditemukan.'},404);
    if(request.headers.get('origin')!==url.origin||!/^application\/json(?:;|$)/i.test(request.headers.get('content-type')||''))return reply({ok:false,error:'Permintaan harus dikirim dari halaman installer yang sama.'},403);
    let token,target;try{({token,target}=await readInput(request));}catch(e){return reply({ok:false,error:e.message},400);}
    const apiBase=/^http:\/\/127\.0\.0\.1:\d+\/cf$/.test(env.NL_INSTALLER_TEST_CF_BASE||'')?env.NL_INSTALLER_TEST_CF_BASE:API;
    const releaseOptions={api:env.NL_INSTALLER_TEST_GH_BASE,raw:env.NL_INSTALLER_TEST_RAW_BASE};
    if(!request.headers.get('accept')?.includes('application/x-ndjson'))return reply(await runInstallation(token,()=>{},apiBase,releaseOptions,target));
    const encoder=new TextEncoder();let connected=true;
    const stream=new ReadableStream({start(controller){
      const emit=event=>{if(connected){try{controller.enqueue(encoder.encode(JSON.stringify(event)+'\n'));}catch{connected=false;}}};
      const task=(async()=>{
        const heartbeat=setInterval(()=>emit({type:'heartbeat'}),5000);
        try{const result=await runInstallation(token,emit,apiBase,releaseOptions,target);emit(result.ok?{type:'done',...result}:{type:'error',...result});}
        catch{emit({type:'error',ok:false,error:'Kesalahan tak terduga; periksa status resource baru di dashboard Cloudflare.'});}
        finally{token='';clearInterval(heartbeat);if(connected){try{controller.close();}catch{}}}
      })();
      if(ctx.waitUntil)ctx.waitUntil(task);
    },cancel(){connected=false;}});
    return new Response(stream,{headers:{'content-type':'application/x-ndjson; charset=utf-8','cache-control':'no-store, no-transform','content-encoding':'identity','x-content-type-options':'nosniff'}});
  }
};
