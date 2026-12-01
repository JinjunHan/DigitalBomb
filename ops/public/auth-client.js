import '/webauthn.js';

async function send(path, body) {
  const res=await fetch('/api/'+path,{ method:body===undefined?'GET':'POST', credentials:'same-origin',
    headers:body===undefined?{}:{'Content-Type':'application/json'}, body:body===undefined?undefined:JSON.stringify(body) });
  const result=await res.json();
  if (!res.ok) { const error=new Error(result.error || '请求失败，请重试');error.status=res.status;throw error; }
  return result;
}
export const login=(username,password)=>send('login',{username,password});
export const logout=()=>send('logout',{});
export const changePassword=(currentPassword,newPassword)=>send('password',{currentPassword,newPassword});
export const listPasskeys=async()=>(await send('passkeys')).items;
export const removePasskey=id=>send('passkeys/remove',{id});
export const supportsPasskeys=()=>!!globalThis.isSecureContext && globalThis.SimpleWebAuthnBrowser.browserSupportsWebAuthn();
async function ceremony(kind,name) {
  if (!supportsPasskeys()) throw Error('当前浏览器不支持通行密钥，请使用密码登录');
  const optionsJSON=await send('passkeys/'+kind+'/options',{});
  let response;
  try {
    const sdk=globalThis.SimpleWebAuthnBrowser;
    response=kind==='register'?await sdk.startRegistration({optionsJSON}):await sdk.startAuthentication({optionsJSON});
  } catch(e) {
    if (e.name==='InvalidStateError') throw Error('此设备已绑定，请使用已有通行密钥');
    throw Error('设备验证已取消或未完成，请重试或使用密码');
  }
  return send('passkeys/'+kind+'/verify',{response,name});
}
export const addPasskey=name=>ceremony('register',name);
export const passkeyLogin=()=>ceremony('login');
