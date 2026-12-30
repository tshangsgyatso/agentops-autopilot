// Cloudflare Worker "agentops-autopilot-ai": Workers AI binding AI; secrets TURNSTILE_SECRET, TICKET_SECRET.
// Every hosted-model call needs a short-lived ticket, which is only issued after a Cloudflare Turnstile
// human check on agentops-autopilot.apps.grok.bot is verified server-side here.
const ALLOWED=['@cf/meta/llama-3.3-70b-instruct-fp8-fast','@cf/mistralai/mistral-small-3.1-24b-instruct','@cf/openai/gpt-oss-20b','@cf/meta/llama-4-scout-17b-16e-instruct','@cf/google/gemma-4-26b-a4b-it'];
const APP_HOST='agentops-autopilot.apps.grok.bot';
const TICKET_TTL_S=300;
const enc=new TextEncoder();
const b64u=(buf)=>btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
async function hmac(secret,data){const k=await crypto.subtle.importKey('raw',enc.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);return b64u(await crypto.subtle.sign('HMAC',k,enc.encode(data)));}
function safeEq(a,b){if(a.length!==b.length)return false;let r=0;for(let i=0;i<a.length;i++)r|=a.charCodeAt(i)^b.charCodeAt(i);return r===0;}
async function checkTicket(env,t){ if(!t||!t.includes('.'))return false; const [p,sig]=t.split('.'); if(!safeEq(await hmac(env.TICKET_SECRET,p),sig))return false; try{const o=JSON.parse(atob(p.replace(/-/g,'+').replace(/_/g,'/')));return typeof o.exp==='number'&&o.exp>Math.floor(Date.now()/1000);}catch{return false;} }
export default { async fetch(request, env) {
  const url=new URL(request.url);
  if (request.method==='GET' && url.pathname==='/health') return Response.json({ok:true,service:'agentops-autopilot-ai-proxy',models:ALLOWED,turnstile:true});
  if (request.method!=='POST') return new Response('not found',{status:404});
  if (request.headers.get('x-agentops-client')!=='agentops-autopilot') return new Response('forbidden',{status:403});
  const len=Number(request.headers.get('content-length')||0); if (len>32000) return new Response('too large',{status:413});
  let body; try { body=await request.json(); } catch { return new Response('bad json',{status:400}); }
  if (url.pathname==='/v1/ticket') {
    const token=String(body.turnstileToken||''); if(!token||token.length>4096) return Response.json({ok:false,error:'missing turnstile token'},{status:401});
    const form=new FormData(); form.append('secret',env.TURNSTILE_SECRET); form.append('response',token); if(body.remoteip) form.append('remoteip',String(body.remoteip).slice(0,64));
    const v=await (await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify',{method:'POST',body:form})).json();
    if(!v.success||v.hostname!==APP_HOST) return Response.json({ok:false,error:'turnstile verification failed',codes:v['error-codes']||[]},{status:401});
    const exp=Math.floor(Date.now()/1000)+TICKET_TTL_S; const p=b64u(enc.encode(JSON.stringify({exp,n:crypto.randomUUID()})));
    return Response.json({ok:true,ticket:p+'.'+(await hmac(env.TICKET_SECRET,p)),expiresAt:exp});
  }
  if (url.pathname!=='/v1/chat') return new Response('not found',{status:404});
  if (!(await checkTicket(env,request.headers.get('x-agentops-ticket')))) return Response.json({error:'valid human-check ticket required'},{status:401});
  const model=ALLOWED.includes(body.model)?body.model:ALLOWED[0];
  if (!Array.isArray(body.messages)||body.messages.length>12) return new Response('bad messages',{status:400});
  const max_tokens=Math.min(Number(body.max_tokens)||1500,3000);
  try { const t0=Date.now(); const out=await env.AI.run(model,{messages:body.messages,max_tokens,temperature:typeof body.temperature==='number'?body.temperature:0.2}); return Response.json({model,latencyMs:Date.now()-t0,result:out}); }
  catch(e) { const msg=String(e&&e.message||e); const status=/limit|quota|429|neuron/i.test(msg)?429:502; return Response.json({error:msg.slice(0,300)},{status}); }
} };
