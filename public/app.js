const tg = window.Telegram?.WebApp;
if (tg) { tg.ready(); tg.expand(); }
const $ = id => document.getElementById(id);
const headers = () => ({ "Content-Type":"application/json", ...(tg?.initData ? {"x-telegram-init-data":tg.initData} : {}) });
async function api(url, options={}) {
  const r = await fetch(url,{...options,headers:{...headers(),...(options.headers||{})}});
  const data = await r.json().catch(()=>({}));
  if(!r.ok) throw new Error(data.error||"Request failed");
  return data;
}
function notice(msg){ $("notice").textContent=msg; }
async function refresh(){
  try{
    const me=await api("/api/me");
    $("balance").textContent=Number(me.balanceTon).toFixed(9);
    $("rate").textContent=Number(me.miningRatePerHour).toFixed(9)+" TON/hr";
    $("session").textContent=me.miningActive?"Active":"Inactive";
    const h=await api("/api/withdrawals");
    $("history").innerHTML=h.withdrawals.length?h.withdrawals.map(w=>`<p><b>${w.amount} ${w.asset}</b> · ${w.status} <small>${new Date(w.created_at).toLocaleString()}</small></p>`).join(""):"No requests yet.";
  }catch(e){notice(e.message);}
}
$("start").onclick=async()=>{try{const d=await api("/api/mining/start",{method:"POST",body:"{}"});notice(d.note);refresh()}catch(e){notice(e.message)}};
$("stop").onclick=async()=>{try{await api("/api/mining/stop",{method:"POST",body:"{}"});notice("Session stopped.");refresh()}catch(e){notice(e.message)}};
$("claim").onclick=async()=>{try{const d=await api("/api/mining/claim",{method:"POST",body:"{}"});notice("Accrued "+d.accruedTon+" TON platform rewards.");refresh()}catch(e){notice(e.message)}};
$("withdraw").onclick=async()=>{try{const d=await api("/api/withdrawals",{method:"POST",body:JSON.stringify({asset:"TON",amount:Number($("amount").value),destination:$("destination").value})});notice("Withdrawal #"+d.withdrawal.id+" submitted for manual review.");refresh()}catch(e){notice(e.message)}};
$("refresh").onclick=refresh;
let tonUI;
$("connect").onclick=async()=>{
  try{
    if(!window.TON_CONNECT_UI){notice("Wallet connector library did not load.");return;}
    if(!tonUI){
      tonUI=new TON_CONNECT_UI.TonConnectUI({manifestUrl:location.origin+"/tonconnect-manifest.json"});
      tonUI.uiOptions={twaReturnUrl:"https://t.me/"};
      tonUI.onStatusChange(async wallet=>{
        if(wallet?.account?.address){
          $("wallet").textContent="Connected: "+wallet.account.address;
          $("destination").value=wallet.account.address;
          try{await api("/api/wallet",{method:"POST",body:JSON.stringify({address:wallet.account.address})})}catch(e){notice(e.message)}
        }
      });
    }
    await tonUI.openModal();
  }catch(e){notice("Wallet connection unavailable: "+e.message)}
};
refresh();
