const fs=require('fs'),os=require('os');
const {Connection,Keypair,VersionedTransaction,PublicKey}=require('/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/node_modules/@solana/web3.js');
const RPC='https://solana-rpc.publicnode.com';
const conn=new Connection(RPC,'confirmed');
const vault=Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(process.env.HOME+'/.config/holoio/vault.json','utf8'))));
const SOL='So11111111111111111111111111111111111111112';
async function jget(url){const r=await fetch(url,{headers:{accept:'application/json','user-agent':'uat'}});if(!r.ok)throw new Error('GET '+r.status+' '+await r.text());return r.json();}
async function jpost(url,body){const r=await fetch(url,{method:'POST',headers:{'content-type':'application/json',accept:'application/json','user-agent':'uat'},body:JSON.stringify(body)});if(!r.ok)throw new Error('POST '+r.status+' '+await r.text());return r.json();}
async function buy(name,mint,lamports){
  const q=await jget(`https://lite-api.jup.ag/swap/v1/quote?inputMint=${SOL}&outputMint=${mint}&amount=${lamports}&slippageBps=200`);
  console.log(name,'quote out',q.outAmount,'impact',q.priceImpactPct);
  const sw=await jpost('https://lite-api.jup.ag/swap/v1/swap',{quoteResponse:q,userPublicKey:vault.publicKey.toBase58(),wrapAndUnwrapSol:true,dynamicComputeUnitLimit:true});
  const tx=VersionedTransaction.deserialize(Buffer.from(sw.swapTransaction,'base64'));
  tx.sign([vault]);
  const raw=tx.serialize();
  let sig;
  for(let i=0;i<5;i++){try{sig=await conn.sendRawTransaction(raw,{skipPreflight:false,maxRetries:3});break}catch(e){if(i===4)throw e;await new Promise(r=>setTimeout(r,800))}}
  const end=Date.now()+90000;
  while(Date.now()<end){const st=await conn.getSignatureStatuses([sig]);const s=st.value&&st.value[0];if(s){if(s.err)throw new Error('swap err '+JSON.stringify(s.err));if(s.confirmationStatus==='confirmed'||s.confirmationStatus==='finalized'){console.log(name,'BOUGHT sig',sig);return sig}}await new Promise(r=>setTimeout(r,400))}
  throw new Error(name+' confirm timeout '+sig);
}
(async()=>{
  const central=await buy('central','CafNJDCEJ1cBZzAt6gboYezTmW6RLE4bJr6NrVWopump',80000000);
  let toro=null;
  try{ toro=await buy('toroSOL','Gmd2K22WVRjhMH7eFfAWNa2y782zKSgHcgd8Gd457Mzt',30000000); }catch(e){ console.log('toroSOL buy skipped:', String(e.message||e).slice(0,200)); }
  fs.writeFileSync('state/quote_buys.json',JSON.stringify({ts:new Date().toISOString(),central,toro},null,2));
})().catch(e=>{console.error('BUY_FAILED',e.message||e);process.exit(1)});
