const V="wh-v100";
const CORE=["./","index.html","manifest.webmanifest","icon-192.png","icon-512.png","icon-maskable-512.png","apple-touch-icon.png","splash-logo.png","splash-desktop.png"];
self.addEventListener("install",e=>{e.waitUntil(
  caches.open(V).then(async c=>{
    await Promise.all(CORE.map(url=>c.add(url).catch(err=>console.warn("SW skip:",url,err))));
  })
)});  /* новая версия ждёт, пока приложение само попросит (SKIP_WAITING) — без внезапных перезагрузок */
self.addEventListener("activate",e=>{e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x!==V).map(x=>caches.delete(x)))).then(()=>self.clients.claim()))});
self.addEventListener("message",e=>{
  if(e.data==="skipWaiting"||e.data?.type==="SKIP_WAITING")self.skipWaiting();
  if(e.data?.type==="GET_VERSION"&&e.source)e.source.postMessage({type:"VERSION",version:V});
});
self.addEventListener("fetch",e=>{
  if(e.request.method!=="GET")return;
  const u=new URL(e.request.url);
  if(u.origin===location.origin&&u.pathname.startsWith("/api/"))return;
  if(u.origin===location.origin&&u.pathname.startsWith("/sse"))return;
  /* пропускаем Range-запросы и медиа — не ломать перемотку видео */
  if(e.request.headers.has("range"))return;
  if(e.request.destination==="video")return;
  if(e.request.destination==="audio")return;
  /* network-first для HTML */
  if(e.request.mode==="navigate"||e.request.destination==="document"||(u.origin===location.origin&&u.pathname.endsWith(".html"))){
    e.respondWith(fetch(e.request).then(r=>{const c=r.clone();caches.open(V).then(x=>x.put(e.request,c));return r}).catch(async()=>{
      const h=await caches.match(e.request);
      if(h)return h;
      return(await caches.match("/index.html"))||(await caches.match("./index.html"));
    }));
    return;
  }
  /* network-first для manifest и sw */
  if(u.pathname.endsWith(".webmanifest")||u.pathname.endsWith("sw.js")){
    e.respondWith(fetch(e.request).then(r=>{const c=r.clone();caches.open(V).then(x=>x.put(e.request,c));return r}).catch(()=>caches.match(e.request)));
    return;
  }
  /* stale-while-revalidate для остальных ресурсов */
  e.respondWith(caches.match(e.request).then(hit=>{
    const net=fetch(e.request).then(r=>{if(r&&(r.ok||r.type==="opaque")){const c=r.clone();caches.open(V).then(x=>x.put(e.request,c))}return r}).catch(()=>hit);
    return hit||net;
  }));
});
