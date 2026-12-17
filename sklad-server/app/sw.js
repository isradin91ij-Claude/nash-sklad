const V="wh-v60";
const CORE=["./","index.html","manifest.webmanifest","icon-192.png","icon-512.png","icon-maskable-512.png","apple-touch-icon.png","splash-logo.png","splash-desktop.png"];
self.addEventListener("install",e=>{e.waitUntil(caches.open(V).then(c=>c.addAll(CORE)).then(()=>self.skipWaiting()))});
self.addEventListener("activate",e=>{e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x!==V).map(x=>caches.delete(x)))).then(()=>self.clients.claim()))});
self.addEventListener("message",e=>{
  if(e.data==="skipWaiting"||e.data?.type==="SKIP_WAITING")self.skipWaiting();
  if(e.data?.type==="GET_VERSION")e.source.postMessage({type:"VERSION",version:V});
});
self.addEventListener("fetch",e=>{
  if(e.request.method!=="GET")return;
  const u=new URL(e.request.url);
  if(u.origin===location.origin&&u.pathname.startsWith("/api/"))return;
  if(u.origin===location.origin&&u.pathname.startsWith("/sse"))return;
  /* network-first для HTML — всегда пытаемся получить свежий */
  if(e.request.mode==="navigate"||e.request.destination==="document"||(u.origin===location.origin&&u.pathname.endsWith(".html"))){
    e.respondWith(fetch(e.request).then(r=>{const c=r.clone();caches.open(V).then(x=>x.put(e.request,c));return r}).catch(()=>caches.match(e.request).then(h=>h||caches.match("index.html"))));
    return;
  }
  /* network-first для manifest и sw — чтобы обновления всегда проходили */
  if(u.pathname.endsWith(".webmanifest")||u.pathname.endsWith("sw.js")){
    e.respondWith(fetch(e.request).then(r=>{const c=r.clone();caches.open(V).then(x=>x.put(e.request,c));return r}).catch(()=>caches.match(e.request)));
    return;
  }
  /* stale-while-revalidate для остальных ресурсов (картинки, видео, иконки) */
  e.respondWith(caches.match(e.request).then(hit=>{
    const net=fetch(e.request).then(r=>{if(r&&(r.ok||r.type==="opaque")){const c=r.clone();caches.open(V).then(x=>x.put(e.request,c))}return r}).catch(()=>hit);
    return hit||net;
  }));
});
