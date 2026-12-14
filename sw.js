/* FitJo : cache hors ligne. Change la version pour forcer la mise à jour. */
const C='fitjo-v1';
self.addEventListener('install',e=>self.skipWaiting());
self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==C).map(k=>caches.delete(k)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',e=>{
  const r=e.request,u=new URL(r.url);
  if(r.method!=='GET'||u.origin!==location.origin)return;
  if(u.pathname.includes('/img/')||u.pathname.endsWith('.png')){
    e.respondWith(caches.open(C).then(c=>c.match(r).then(hit=>hit||fetch(r).then(n=>{c.put(r,n.clone());return n}))));
    return;
  }
  e.respondWith(fetch(r).then(n=>{const cp=n.clone();caches.open(C).then(c=>c.put(r,cp));return n}).catch(()=>caches.match(r)));
});
