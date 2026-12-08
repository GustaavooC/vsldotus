'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const dns = require('node:dns/promises');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { directCandidates, discoverCandidates } = require('./media-resolver');

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || '/data';
const STATE = path.join(DATA_DIR, 'jobs.json');
const TTL_MS = 24 * 60 * 60 * 1000;
const MAX_BYTES = Number(process.env.MAX_OUTPUT_BYTES || 1500000000);
const MAX_JOBS = 30;
const TIME_LIMIT = 3 * 60 * 60 * 1000;
const WORKERS = new Map();
const JOBS = new Map();
let running = false;
fs.mkdirSync(DATA_DIR, { recursive: true });

function save() {
  const out = Array.from(JOBS.values()).map(j => {
    const { pid, ...data } = j;
    return data;
  });
  try {
    const tmp = STATE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(out));
    fs.renameSync(tmp, STATE);
  } catch(e) { console.error('save failed', e.message); }
}
try {
  const saved = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  for (const j of saved) {
    if (j.status === 'processing' || j.status === 'queued') {
      j.status = 'error';
      j.error = 'O servidor reiniciou antes do download terminar. Inicie novamente.';
    }
    if (j.status === 'done' && !fs.existsSync(j.file)) {
      j.status = 'error'; j.error = 'Arquivo não encontrado no armazenamento.';
    }
    JOBS.set(j.id, j);
  }
} catch(_) {}

function badIp(ip) {
  if (net.isIP(ip) === 4) {
    const o = ip.split('.').map(Number);
    return o[0] === 0 || o[0] === 10 || o[0] === 127 || o[0] >= 224 ||
      (o[0] === 169 && o[1] === 254) || (o[0] === 192 && o[1] === 168) ||
      (o[0] === 172 && o[1] >= 16 && o[1] <= 31) ||
      (o[0] === 100 && o[1] >= 64 && o[1] <= 127) ||
      (o[0] === 198 && (o[1] === 18 || o[1] === 19));
  }
  if (net.isIP(ip) === 6) {
    const v = ip.toLowerCase();
    if (v.includes('.')) return badIp(v.substring(v.lastIndexOf(':') + 1));
    return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') ||
      /^fe[89ab]/.test(v) || v.startsWith('2001:db8');
  }
  return true;
}
async function publicUrl(link) {
  const u = new URL(link);
  if (u.protocol !== 'https:' || u.username || u.password || u.port) throw new Error('Use uma URL HTTPS pública, sem credenciais ou porta personalizada.');
  if (u.hostname === 'localhost' || u.hostname.endsWith('.local') || u.hostname.endsWith('.internal')) throw new Error('Endereço interno não permitido.');
  const allow = (process.env.ALLOWED_HOSTS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  if (allow.length && !allow.some(h => u.hostname === h || u.hostname.endsWith('.' + h))) throw new Error('Este domínio não está autorizado no servidor.');
  const records = await dns.lookup(u.hostname, { all: true, verbatim: true });
  if (!records.length || records.some(r => badIp(r.address))) throw new Error('Endereço IP privado ou inválido não permitido.');
  return u.href;
}
function extract(raw) {
  const input = String(raw || '').trim();
  let link = input;
  let ref = '';
  if (input.includes('curl ') || input.includes('--url ')) {
    const match = input.match(/--url\s+['"]([^'"]+)['"]/i) || input.match(/https:\/\/[^\s'"]+/);
    if (!match) throw new Error('Nenhuma URL encontrada no comando curl.');
    link = match[1] || match[0];
    const referer = input.match(/-H\s+['"]referer:\s*([^'"]+)['"]/i);
    const origin = input.match(/-H\s+['"]origin:\s*([^'"]+)['"]/i);
    ref = (referer && referer[1]) || (origin && origin[1]) || '';
  }
  if (!/^https:\/\//i.test(link)) throw new Error('Cole uma URL HTTPS ou um curl que contenha a URL do vídeo.');
  return { link, ref };
}
function candidates(link) { return directCandidates(link); }
function methodOf(link) {
  if (/\/segment_\d+\.ts(?:\?|$)/i.test(link)) return 'Segmento VTurb → playlist → FFmpeg';
  if (/\.m3u8(?:\?|$)/i.test(link)) return 'HLS → FFmpeg';
  if (/\.mp4(?:\?|$)/i.test(link)) return 'MP4 direto → FFmpeg';
  return 'Página de vídeo → detecção VTurb / yt-dlp';
}
function clean() {
  for (const [id, j] of JOBS) {
    if (Date.now() - j.createdAt > TTL_MS && j.status !== 'processing' && j.status !== 'queued') {
      if (j.file) fs.rmSync(j.file, {force:true});
      JOBS.delete(id);
    }
  }
  save();
}
setInterval(clean, 60 * 60 * 1000).unref();
clean();

function execProc(command, args, job, timeout = TIME_LIMIT) {
  return new Promise(resolve => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, HOME:'/tmp' } });
    WORKERS.set(job.id, child);
    let tail = '';
    let text = '';
    let exceeded = false;
    let lastUpdate = 0;
    const timer = setTimeout(() => { exceeded = true; child.kill('SIGTERM'); }, timeout);
    child.stdout.on('data', chunk => {
      const out = chunk.toString(); text = (text + out).slice(-10000);
      const m = text.match(/out_time_ms=(\d+)/g);
      if (m && job.duration > 0) {
        const sec = Number(m[m.length - 1].split('=')[1]) / 1e6;
        job.percent = Math.min(99, Math.round(100 * sec / job.duration));
      }
      const percentages = out.match(/(\d+(?:\.\d+)?)%/g);
      if (percentages && command === 'yt-dlp') job.percent = Math.min(99, Math.round(parseFloat(percentages[percentages.length-1])));
      if (Date.now() - lastUpdate > 1400) {
        lastUpdate = Date.now();
        try { if (fs.existsSync(job.workingFile)) job.bytes = fs.statSync(job.workingFile).size; } catch(_) {}
        if (job.bytes > MAX_BYTES) { exceeded = true; child.kill('SIGTERM'); }
        job.updatedAt = Date.now();
        save();
      }
    });
    child.stderr.on('data', chunk => { tail = (tail + chunk.toString()).slice(-4000); });
    child.on('error', err => { tail = err.message; });
    child.on('close', code => {
      clearTimeout(timer);
      WORKERS.delete(job.id);
      resolve({ok: code === 0 && !exceeded, tail, text, exceeded});
    });
  });
}
function headerBlock(job) {
  if (!job.referer) return '';
  try {
    const url = new URL(job.referer);
    const site = url.origin;
    return 'Referer: ' + job.referer + '\r\nOrigin: ' + site + '\r\nUser-Agent: Mozilla/5.0\r\n';
  } catch(_) { return ''; }
}

async function testHlsPlaylist(link, referer) {
  const controller = new AbortController();
  const abort = setTimeout(() => controller.abort(), 9000);
  try {
    const headers = {
      'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X) AppleWebKit/537.36 Chrome/158.0.0.0 Safari/537.36',
      'accept': '*/*'
    };
    if (referer) {
      headers.referer = referer;
      headers.origin = new URL(referer).origin;
    }
    let target = link;
    for (let n = 0; n < 3; n++) {
      await publicUrl(target);
      const response = await fetch(target, { headers, redirect: 'manual', signal: controller.signal });
      if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
        target = new URL(response.headers.get('location'), target).href;
        await response.body?.cancel().catch(() => {});
        continue;
      }
      if (!response.ok || !response.body) return false;
      const reader = response.body.getReader();
      let first = '';
      try {
        // A valid M3U8 starts with #EXTM3U; no need to download the entire playlist here.
        const {value} = await reader.read();
        first = value ? Buffer.from(value).toString('utf8').slice(0, 2048) : '';
      } finally {
        await reader.cancel().catch(() => {});
      }
      return first.trimStart().startsWith('#EXTM3U');
    }
    return false;
  } catch (_) {
    return false;
  } finally {
    clearTimeout(abort);
  }
}
async function selectPlaylists(urls, referer) {
  const streams = urls.filter(url => /\.m3u8(?:\?|$)/i.test(url));
  if (!streams.length) return urls;
  // In parallel: a slow or nonexistent CDN path no longer blocks the next path.
  const found=[];
  for (let i=0; i<streams.length; i+=8) {
    const batch=streams.slice(i,i+8);
    const states=await Promise.all(batch.map(url=>testHlsPlaylist(url,referer)));
    states.forEach((ok,index)=>{if(ok) found.push(batch[index]);});
    if (found.length) break;
  }
  return found;
}
async function downloadParallelHls(job, link, output) {
  const target = path.join(DATA_DIR,job.id+'.fast.%(ext)s');
  job.detail = 'Baixando HLS em paralelo (até 8 fragmentos)';
  job.percent = null; job.bytes = 0;
  job.workingFile = path.join(DATA_DIR,job.id+'.fast.mp4');
  job.updatedAt = Date.now(); save();
  const args = [
    '--no-playlist','--newline','--no-cache-dir','--no-part',
    '--concurrent-fragments','8',
    '--retries','3','--fragment-retries','3',
    '--socket-timeout','15','--max-filesize','1500M',
    '--format','best[height<=720]/best',
    '--remux-video','mp4','--merge-output-format','mp4',
    '--output',target
  ];
  if (job.referer) {
    args.push('--referer',job.referer);
    args.push('--add-headers','Origin:'+new URL(job.referer).origin);
  }
  args.push('--user-agent','Mozilla/5.0 (Macintosh; Intel Mac OS X) AppleWebKit/537.36 Chrome/158.0.0.0 Safari/537.36');
  args.push(link);
  const response=await execProc('yt-dlp',args,job);
  if (job.status === 'cancelled') return {ok:false,reason:'cancelled'};
  const files=fs.readdirSync(DATA_DIR).filter(name=>name.startsWith(job.id+'.fast.') && name.endsWith('.mp4'));
  if (response.ok && files.length) {
    const file=path.join(DATA_DIR,files[0]);
    if (fs.statSync(file).size > 4096 && fs.statSync(file).size <= MAX_BYTES) {
      fs.renameSync(file,output);
      job.bytes=fs.statSync(output).size;
      job.percent=100;
      job.status='done';
      job.detail='MP4 pronto (download paralelo)';
      job.updatedAt=Date.now();save();
      return {ok:true};
    }
  }
  for(const name of fs.readdirSync(DATA_DIR)) {
    if(name.startsWith(job.id+'.fast.')) {
      try{fs.rmSync(path.join(DATA_DIR,name),{force:true});}catch(_){}
    }
  }
  return {ok:false,reason:response.tail || response.text || 'Playlist não processada'};
}

async function processJob(job) {
  job.status = 'processing'; job.startedAt = Date.now(); job.updatedAt = Date.now(); save();
  const output = job.file;
  const temp = output.replace(/\.mp4$/, '.part.mp4');
  let refHeaders = headerBlock(job);
  let lastError = '';
  let urls = candidates(job.url);
  try {
    if (!urls.length) {
      job.detail = 'Inspecionando a página e procurando o player VTurb';
      job.updatedAt=Date.now(); save();
      const found = await discoverCandidates(job.url, job.referer, publicUrl);
      urls = found.urls;
      if (!job.referer && found.referer) {
        job.referer = found.referer;
        refHeaders = headerBlock(job);
      }
      if (urls.length) {
        job.method = 'Página VSL → VTurb / FFmpeg';
        job.detail = 'Vídeo identificado. Tentando playlist principal';
        save();
      }
    }
    // Validate playlists first, avoiding sequential ffprobe + ffmpeg requests to dead URLs.
    if (urls.some(url=>/\.m3u8(?:\?|$)/i.test(url))) {
      job.detail = 'Localizando playlist HLS válida';
      job.updatedAt=Date.now(); save();
      const valid = await selectPlaylists(urls, job.referer);
      if (valid.length) urls = valid;
    }
    for (const link of urls) {
      if (job.status === 'cancelled') return;
      if (/\.m3u8(?:\?|$)/i.test(link)) {
        const accelerated=await downloadParallelHls(job,link,output);
        if (accelerated.ok) return;
        if(job.status==='cancelled') return;
        lastError=accelerated.reason;
      }
      // FFmpeg remains a compatibility fallback for nonstandard HLS and direct MP4.
      job.detail = 'Tentando FFmpeg: '+new URL(link).pathname.split('/').pop();
      job.percent = null; job.bytes = 0; job.duration = 0; job.workingFile = temp; save();
      try { fs.rmSync(temp, {force:true}); } catch (_) {}
      const args = ['-hide_banner','-loglevel','error','-nostdin','-y','-rw_timeout','25000000'];
      if (refHeaders) args.push('-headers',refHeaders);
      args.push('-i',link,'-map','0:v:0?','-map','0:a:0?','-c','copy','-movflags','+faststart','-progress','pipe:1',temp);
      const result = await execProc('ffmpeg',args,job);
      if (result.ok && fs.existsSync(temp) && fs.statSync(temp).size > 4096) {
        fs.renameSync(temp, output);
        job.bytes = fs.statSync(output).size;
        job.percent = 100; job.status='done'; job.detail='MP4 pronto'; job.updatedAt=Date.now(); save(); return;
      }
      lastError = result.tail || lastError;
    }
    if (job.status === 'cancelled') return;
    if (!candidates(job.url).length) {
      job.detail = 'Tentando extrair o player por yt-dlp (fallback)';
      job.percent = null; job.workingFile=path.join(DATA_DIR,job.id+'.yt.mp4'); save();
      const format = path.join(DATA_DIR,job.id+'.yt.%(ext)s');
      const args = ['--no-playlist','--newline','--retries','2','--fragment-retries','2','--socket-timeout','25','--max-filesize','1500M','--merge-output-format','mp4','--remux-video','mp4','-f','bv*+ba/best','-o',format];
      if (job.referer) args.push('--referer',job.referer);
      args.push(job.url);
      const result = await execProc('yt-dlp',args,job);
      const found = fs.readdirSync(DATA_DIR).find(name => name.startsWith(job.id+'.yt.') && name.endsWith('.mp4'));
      if (result.ok && found) {
        fs.renameSync(path.join(DATA_DIR,found),output);
        job.bytes = fs.statSync(output).size;
        job.percent=100; job.status='done'; job.detail='MP4 pronto';job.updatedAt=Date.now();save();return;
      }
      lastError = result.tail || result.text;
    }
    if (job.status === 'cancelled') return;
    throw new Error('Não foi possível obter a gravação. Verifique acesso, playlist e domínio de origem. ' + lastError.slice(-440));
  } catch(err) {
    if (job.status !== 'cancelled') { job.status='error';job.error=err.message.slice(0,850);job.updatedAt=Date.now(); }
    save();
  } finally {
    try { fs.rmSync(temp,{force:true}); } catch(_) {}
    for (const name of fs.readdirSync(DATA_DIR)) {
      if (name.startsWith(job.id+'.yt.') && name !== path.basename(output)) {
        try {fs.rmSync(path.join(DATA_DIR,name),{force:true});} catch(_) {}
      }
    }
    save();
  }
}
async function pump() {
  if (running) return;
  running = true;
  try {
    while (true) {
      const job = Array.from(JOBS.values()).find(j=>j.status==='queued');
      if (!job) break;
      await processJob(job);
    }
  } finally {running=false;}
}
function send(res,status,data) {
  res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
  res.end(JSON.stringify(data));
}
function short(j) {
  const { id, url, method, status, percent, bytes, createdAt, updatedAt, detail, error, duration } = j;
  return {id,url,method,status,percent,bytes,createdAt,updatedAt,detail,error,duration};
}
function readBody(req) {
  return new Promise((resolve,reject) => {
    let data='';
    req.on('data',c=>{data+=c; if(data.length>50000){req.destroy();reject(new Error('Dados excedem limite.'));}});
    req.on('end',()=>{try{resolve(JSON.parse(data));}catch(_){reject(new Error('JSON inválido.'));}});
    req.on('error',reject);
  });
}
const html = fs.readFileSync(path.join(__dirname,'public','index.html'));
const server = http.createServer(async (req,res) => {
  res.setHeader('x-content-type-options','nosniff');
  res.setHeader('referrer-policy','no-referrer');
  res.setHeader('x-frame-options','DENY');
  res.setHeader('content-security-policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
  const pathname = new URL(req.url,'http://localhost').pathname;
  try {
    if(req.method==='GET' && pathname==='/health') return send(res,200,{ok:true,service:'VSL Studio',running,queued:Array.from(JOBS.values()).filter(j=>j.status==='queued').length});
    if(req.method==='GET' && pathname==='/') {
      res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'});
      return res.end(html);
    }
    if(req.method==='GET' && pathname==='/api/jobs') return send(res,200,{jobs:Array.from(JOBS.values()).sort((a,b)=>b.createdAt-a.createdAt).map(short)});
    if(req.method==='POST' && pathname==='/api/inspect') {
      const data = await readBody(req);
      const src = extract(data.input);
      await publicUrl(src.link);
      if (src.ref) await publicUrl(src.ref);
      const ref = data.referer || src.ref || '';
      if(ref) await publicUrl(ref);
      const located = await discoverCandidates(src.link,ref,publicUrl);
      return send(res,200,{
        url:src.link,
        method:located.urls.length && !candidates(src.link).length ? 'Página VSL → VTurb / FFmpeg' : methodOf(src.link),
        candidates:located.urls,
        referer:located.referer,
        identification:located.identified
      });
    }
    if(req.method==='POST' && pathname==='/api/jobs') {
      const data = await readBody(req);
      const src = extract(data.input);
      await publicUrl(src.link);
      const ref = String(data.referer||src.ref||'').trim();
      if(ref) await publicUrl(ref);
      if (Array.from(JOBS.values()).filter(j => ['queued','processing'].includes(j.status)).length >= 8) throw new Error('Fila cheia. Tente novamente depois.');
      if (JOBS.size >= MAX_JOBS) {
        for(const j of Array.from(JOBS.values()).filter(j=>!['queued','processing'].includes(j.status)).slice(0,5)){
          if(j.file) fs.rmSync(j.file,{force:true});
          JOBS.delete(j.id);
        }
      }
      const id=randomUUID();
      const now=Date.now();
      const job={id,createdAt:now,updatedAt:now,url:src.link,referer:ref,method:methodOf(src.link),status:'queued',detail:'Aguardando na fila',percent:null,bytes:0,duration:0,file:path.join(DATA_DIR,id+'.mp4'),workingFile:''};
      JOBS.set(id,job);save();
      setImmediate(()=>pump().catch(err=>console.error('pump failed',err)));
      return send(res,201,{job:short(job)});
    }
    const match=pathname.match(/^\/api\/jobs\/([a-f0-9-]{36})(?:\/(file))?$/);
    if(match) {
      const j=JOBS.get(match[1]);
      if(!j) return send(res,404,{error:'Trabalho não encontrado.'});
      if(req.method==='GET' && !match[2]) return send(res,200,{job:short(j)});
      if(req.method==='GET' && match[2]) {
        if(j.status!=='done'||!fs.existsSync(j.file)) return send(res,404,{error:'Arquivo ainda não disponível.'});
        const stat=fs.statSync(j.file);
        res.writeHead(200,{'content-type':'video/mp4','content-length':stat.size,'content-disposition':'attachment; filename="VSL_'+j.id.slice(0,8)+'.mp4"','cache-control':'private, no-store','accept-ranges':'none'});
        return fs.createReadStream(j.file).pipe(res);
      }
      if(req.method==='DELETE' && !match[2]) {
        if (j.status==='processing') {j.status='cancelled';WORKERS.get(j.id)?.kill('SIGTERM');}
        else j.status='cancelled';
        j.updatedAt=Date.now();
        if(j.status!=='processing') { try {fs.rmSync(j.file,{force:true});}catch(_){} }
        save();return send(res,200,{ok:true});
      }
    }
    return send(res,404,{error:'Rota não encontrada.'});
  } catch(e) {
    console.error('request failed',e.message);
    return send(res,400,{error:e.message});
  }
});
server.listen(PORT,'0.0.0.0',()=>console.log('VSL Studio Cloud on port '+PORT));
process.on('SIGTERM',()=>{for(const p of WORKERS.values())p.kill('SIGTERM');save();server.close();});
