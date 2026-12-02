/* NIGHTLINES v1.0.0 — Fetch only from the official repository. Cloudflare credentials are never sent here. */
import { DEC } from './crypto.js';
export const OFFICIAL_REPO='awaqian/Nightlines';
const MAX_SOURCE=8*1024*1024;
const RAW='https://raw.githubusercontent.com';
export async function sha256(bytes){return [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(b=>b.toString(16).padStart(2,'0')).join('');}
async function limited(response,max){
  if(!response.ok)throw Error('Gagal mengunduh file resmi: HTTP '+response.status);
  if(Number(response.headers.get('content-length'))>max)throw Error('Ukuran file resmi melebihi batas yang diizinkan.');
  const reader=response.body.getReader(),parts=[];let length=0;
  try{while(true){const part=await reader.read();if(part.done)break;length+=part.value.byteLength;if(length>max){await reader.cancel();throw Error('Ukuran file resmi melebihi batas yang diizinkan.');}parts.push(part.value);}}finally{reader.releaseLock();}
  const data=new Uint8Array(length);let offset=0;for(const part of parts){data.set(part,offset);offset+=part.length;}return data;
}
function validateModule(bytes){
  const text=DEC.decode(bytes);
  if(bytes.length<1000||/^\s*(?:<!doctype|<html)/i.test(text)||!(/\bexport\s*(?:default\b|\{[^}]{0,1000}\bdefault\b[^}]*\})/.test(text.slice(-5000))))throw Error('File yang diterima tidak memiliki struktur modul panel yang valid; instalasi dihentikan.');
  const header=text.slice(0,250).match(/^\/\/ NIGHTLINES v(\d+\.\d+\.\d+(?:-[\w.-]+)?) — Cloudflare Workers Standalone Edition(?:\r?\n|$)/);
  if(!header)throw Error('Header dan versi file resmi tidak valid; instalasi dihentikan.');
  return header[1];
}
export async function fetchLatestBundle(notify=()=>{},options={}){
  // Fixed official origin: no API dependency, token, mirror, or embedded fallback.
  // Only server-side loopback overrides are accepted for the local test suite.
  const raw=/^http:\/\/127\.0\.0\.1:\d+\/ghraw$/.test(options.raw||'')?options.raw:RAW;
  const sourceURL=RAW+'/'+OFFICIAL_REPO+'/main/worker-single-file.js';
  notify('Mengunduh file panel terbaru langsung dari branch main repositori resmi…');
  const url=(raw===RAW?sourceURL:raw+'/'+OFFICIAL_REPO+'/main/worker-single-file.js')+'?nl_install='+crypto.randomUUID();
  let response;
  try{response=await fetch(url,{headers:{accept:'application/javascript','user-agent':'NIGHTLINES-Official-Installer'},credentials:'omit',referrerPolicy:'no-referrer',cache:'no-store',redirect:'manual',signal:AbortSignal.timeout(25000)});}
  catch{throw Error('Unduhan langsung file resmi gagal terhubung; periksa koneksi installer ke raw.githubusercontent.com lalu coba lagi.');}
  if(!response.ok)throw Error('Unduhan langsung dari repositori resmi gagal: HTTP '+response.status+'; respons ini berasal dari sumber unduhan, bukan verifikasi token Cloudflare.');
  if(/text\/html/i.test(response.headers.get('content-type')||''))throw Error('Sumber unduhan mengirim halaman HTML alih-alih kode panel; instalasi dihentikan.');
  const bytes=await limited(response,MAX_SOURCE),installedVersion=validateModule(bytes),hash=await sha256(bytes);
  notify('File versi '+installedVersion+' berhasil diunduh; siap dipasang.');
  // SHA-256 is an identifier, not an independently authenticated checksum.
  return {source:bytes,version:installedVersion,sha256:hash,ref:'main',sourceURL,verifiedHash:false};
}
