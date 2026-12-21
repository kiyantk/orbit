// React StrictMode/Fast Refresh replay effects while retaining refs and state.
// Reuse the same temporary source during that replay; dispose after a real
// release, including a late open response or a still-running preparation.
export function createEditorSession(api, id, previous) {
  const session={api,id,active:false,started:false,failed:false,result:null,closing:null,presented:false};
  session.promise=Promise.resolve().then(async()=>{
    if(previous) await closeEditorSession(previous);
    if(!session.active || session.closing) return null;
    session.started=true;
    const result=await api.open(id);
    if(!result.success) throw new Error(result.error);
    session.result=result;
    return result;
  });
  session.promise.catch(()=>{session.failed=true;});
  return session;
}

export function closeEditorSession(session) {
  if(!session.closing) session.closing=Promise.resolve().then(async()=>{
    const token=session.result?.token;
    // No token yet means this window's preparation must be cancelled by owner.
    if(session.started && !session.failed) await session.api.close(token).catch(()=>{});
    const result=await session.promise.catch(()=>null);
    if(result?.token && result.token!==token) await session.api.close(result.token).catch(()=>{});
  });
  return session.closing;
}

export function releaseEditorSession(session) {
  session.active=false;
  return Promise.resolve().then(()=>session.active?undefined:closeEditorSession(session));
}
