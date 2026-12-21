import { createEditorSession, releaseEditorSession } from '../photoEditor/session';

const pending=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
const tick=async()=>{await Promise.resolve();await Promise.resolve();await Promise.resolve();};
const source={success:true,token:'source',width:600,height:400};

test('effect replay retains prepared files and uses one open request', async()=>{
  const api={open:jest.fn(async()=>source),close:jest.fn(async()=>({success:true}))};
  const session=createEditorSession(api,1);session.active=true;
  await session.promise;
  const release=releaseEditorSession(session);session.active=true;
  await release;
  expect(session.result).toBe(source);expect(api.open).toHaveBeenCalledTimes(1);expect(api.close).not.toHaveBeenCalled();
  await releaseEditorSession(session);
  expect(api.close).toHaveBeenCalledWith('source');
});

test('real unmount cancels preparation and closes a late successful open response', async()=>{
  const opening=pending(),api={open:jest.fn(()=>opening.promise),close:jest.fn(async()=>({success:true}))};
  const session=createEditorSession(api,1);session.active=true;await tick();
  const release=releaseEditorSession(session);await tick();
  expect(api.close).toHaveBeenCalledWith(undefined);
  opening.resolve(source);await release;
  expect(api.close).toHaveBeenLastCalledWith('source');
});

test('changing images waits for prior cleanup before starting another open', async()=>{
  const closing=pending(),api={open:jest.fn(async id=>({...source,token:String(id)})),close:jest.fn(()=>closing.promise)};
  const first=createEditorSession(api,1);first.active=true;await first.promise;
  const release=releaseEditorSession(first);
  const second=createEditorSession(api,2,first);second.active=true;await tick();
  expect(api.open).toHaveBeenCalledTimes(1);
  closing.resolve({success:true});await release;await second.promise;
  expect(api.open).toHaveBeenLastCalledWith(2);expect(api.close).toHaveBeenCalledTimes(1);
  await releaseEditorSession(second);
});

test('unmount before deferred setup skips opening; failed opens do not leave retained sessions', async()=>{
  const api={open:jest.fn(async()=>({success:false,error:'bad image'})),close:jest.fn(async()=>({success:true}))};
  const unused=createEditorSession(api,1);unused.active=true;await releaseEditorSession(unused);
  expect(api.open).not.toHaveBeenCalled();expect(api.close).not.toHaveBeenCalled();
  const failed=createEditorSession(api,1);failed.active=true;
  await expect(failed.promise).rejects.toThrow('bad image');
  expect(failed.failed).toBe(true);await releaseEditorSession(failed);
  expect(api.close).not.toHaveBeenCalled();
});
