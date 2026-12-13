/**
 * Service Worker (§3).
 *
 * Sirve exclusivamente el shell. NO cachea ni un solo dato financiero, porque
 * no existe ninguna peticion de red que devuelva datos del usuario: IndexedDB
 * es la fuente de verdad y el dominio nunca sale del dispositivo.
 */

const VERSION = 'v35';
const SHELL = `shell-${VERSION}`;
const ASSETS = `assets-${VERSION}`;

const PRECARGA = [
  './',
  './index.html',
  './manifest.webmanifest',
  './estilos/app.css?v=10',
  './src/app/main.js?v=13',
  './src/app/comandos.js',
  './src/app/banco.js',
  './src/app/pasarela.js',
  './src/app/estado.js',
  './src/app/reloj.js',
  './src/datos/esquema.js',
  './src/datos/motor-idb.js',
  './src/datos/motor-memoria.js',
  './src/datos/boveda.js',
  './src/datos/repo.js',
  './src/datos/cifrado-banco.js',
  './src/dominio/dinero.js',
  './src/dominio/buckets.js',
  './src/dominio/reparto.js',
  './src/dominio/predicados.js',
  './src/dominio/reglas.js',
  './src/dominio/clasificador.js',
  './src/dominio/categorias.js',
  './src/dominio/periodo.js',
  './src/dominio/cierre.js',
  './src/dominio/carry.js',
  './src/dominio/diagnostico.js',
  './src/dominio/redondeo.js',
  './src/dominio/informales.js',
  './src/dominio/destinos.js',
  './src/dominio/sobrante.js',
  './src/dominio/ciclo.js',
  './src/dominio/banco/clasificar.js',
  './src/dominio/banco/propios.js',
  './src/dominio/banco/reglas-banco.js',
  './src/dominio/banco/cnae.js',
  './src/dominio/banco/reposiciones.js',
  './src/ui/componentes.js',
  './src/ui/hojas.js',
  './iconos/icono-180.png?v=2',
  './iconos/icono-192.png?v=2',
];

self.addEventListener('install', (evento) => {
  evento.waitUntil(
    caches.open(SHELL).then((cache) =>
      // addAll falla entero si un recurso falla; se añaden de uno en uno para
      // que un icono ausente no impida instalar el Service Worker.
      // `cache: 'reload'` salta la caché HTTP del navegador. GitHub Pages deja
      // los archivos 10 minutos en ella: sin esto, una versión nueva instalada
      // justo después de publicar podía guardar archivos viejos como nuevos.
      Promise.all(PRECARGA.map((url) => cache.add(new Request(url, { cache: 'reload' })).catch(() => null))),
    ),
  );
  // Actualización automática: el worker nuevo toma el control en cuanto se
  // instala. La recarga de la página NO es inmediata: main.js espera a que no
  // haya un importe a medio teclear ni una hoja abierta, para no destruir trabajo.
  self.skipWaiting();
});

self.addEventListener('activate', (evento) => {
  evento.waitUntil(
    (async () => {
      const vivos = [SHELL, ASSETS];
      for (const clave of await caches.keys()) {
        if (!vivos.includes(clave)) await caches.delete(clave);
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (evento) => {
  if (evento.data?.type === 'ACTIVAR_AHORA') self.skipWaiting();
});

self.addEventListener('fetch', (evento) => {
  const peticion = evento.request;
  if (peticion.method !== 'GET') return;

  const url = new URL(peticion.url);
  if (url.origin !== location.origin) return;

  // Navegacion: cache-first sobre el shell, pero SOLO para las rutas de la
  // propia app. Devolver index.html ante cualquier navegacion secuestra
  // cualquier otra pagina del mismo origen —prueba.html, sin ir mas lejos— y
  // el usuario ve la app creyendo que abrio otra cosa.
  const ESTA_APP = new Set(['/', '/index.html']);
  const raizScope = new URL('./', self.registration.scope).pathname;
  const rutaRelativa = url.pathname.startsWith(raizScope)
    ? `/${url.pathname.slice(raizScope.length)}`
    : url.pathname;

  if (peticion.mode === 'navigate' && ESTA_APP.has(rutaRelativa)) {
    evento.respondWith(
      (async () => {
        const cacheado = await caches.match('./index.html');
        if (cacheado) {
          // Revalidacion en segundo plano: nunca bloquea la respuesta.
          evento.waitUntil(
            fetch(peticion.url, { cache: 'no-cache' })
              .then((red) => red.ok && caches.open(SHELL).then((c) => c.put('./index.html', red.clone())))
              .catch(() => null),
          );
          return cacheado;
        }
        try {
          return await fetch(peticion);
        } catch {
          return new Response('<h1>Sin conexión y sin copia local</h1>', {
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
            status: 503,
          });
        }
      })(),
    );
    return;
  }

  // Resto de recursos del propio origen: cache-first.
  evento.respondWith(
    (async () => {
      const cacheado = await caches.match(peticion);
      if (cacheado) return cacheado;
      try {
        const red = await fetch(peticion);
        if (red.ok) {
          const cache = await caches.open(ASSETS);
          cache.put(peticion, red.clone());
        }
        return red;
      } catch (e) {
        return new Response('', { status: 504 });
      }
    })(),
  );
});

/**
 * Web Push (D12): el push llega VACÍO. Este handler pregunta a tu pasarela qué
 * pasó (con el token del iPhone, leído de IndexedDB) y escribe el aviso. Así
 * ningún dato tuyo pasa por el servicio de push de Apple.
 */
function leerAjusteBanco() {
  return new Promise((resolver) => {
    let peticion;
    try {
      peticion = indexedDB.open('finc');
    } catch {
      resolver(null);
      return;
    }
    peticion.onerror = () => resolver(null);
    peticion.onsuccess = () => {
      const bd = peticion.result;
      try {
        // 'pasarelaSw' va sin sellar (la bóveda con PIN no se puede abrir aquí);
        // 'banco' solo sirve si FINC funciona sin PIN.
        const st = bd.transaction('settings').objectStore('settings');
        const get = st.get('pasarelaSw');
        get.onsuccess = () => {
          if (get.result?.url) return resolver({ pasarela: get.result });
          const viejo = st.get('banco');
          viejo.onsuccess = () => resolver(viejo.result ?? null);
          viejo.onerror = () => resolver(null);
        };
        get.onerror = () => resolver(null);
      } catch {
        resolver(null);
      }
    };
  });
}

function textoDeAviso(a) {
  const n = (x, uno, varios) => `${x} ${x === 1 ? uno : varios}`;
  switch (a?.tipo) {
    case 'POR_CLASIFICAR':
      return a.porDecidir
        ? ['Nubank', `${n(a.nuevos, 'movimiento nuevo', 'movimientos nuevos')} · ${n(a.porDecidir, 'necesita', 'necesitan')} tu clasificación.`, 'pendientes']
        : ['Nubank', `${n(a.nuevos, 'movimiento nuevo', 'movimientos nuevos')}. Ábrelo para revisar.`, 'pendientes'];
    case 'REAUTORIZAR':
      return ['Nubank necesita autorización', 'La autorización caducó. Renuévala en meu.pluggy.ai para seguir importando.', 'ajustes'];
    case 'CADUCA_1':
    case 'CADUCA_7':
    case 'CADUCA_30':
      return ['Autorización de Nubank', `Caduca en ${n(a.dias, 'día', 'días')}. Renuévala en meu.pluggy.ai.`, 'ajustes'];
    case 'FALLA':
      return ['Nubank no se sincroniza', 'Hace más de un día que no llegan datos. Mira el estado en Ajustes.', 'ajustes'];
    case 'RESUMEN_DIARIO':
      return ['Resumen de Nubank', `Ayer: ${n(a.nuevos, 'movimiento', 'movimientos')}${a.porDecidir ? `, ${a.porDecidir} por clasificar` : ''}.`, a.porDecidir ? 'pendientes' : ''];
    case 'RESUMEN_SEMANAL':
      return ['Tu semana con Nubank', `${n(a.nuevos, 'movimiento', 'movimientos')}${a.porDecidir ? `, ${a.porDecidir} por clasificar` : ''}.`, a.porDecidir ? 'pendientes' : ''];
    // El iPhone ya muestra «finc» como nombre de la app: el título no lo repite.
    case 'PRUEBA':
      return ['Avisos activados', 'Los movimientos de Nubank te avisarán aquí.', ''];
    default:
      return ['Tienes algo pendiente', 'Abre la app para revisarlo.', ''];
  }
}

self.addEventListener('push', (evento) => {
  evento.waitUntil(
    (async () => {
      let aviso = null;
      try {
        const ajuste = await leerAjusteBanco();
        const p = ajuste?.pasarela;
        if (p?.url && p?.token) {
          const r = await fetch(`${p.url}/estado`, { headers: { Authorization: `Bearer ${p.token}` } });
          if (r.ok) aviso = (await r.json()).ultimoAviso ?? null;
        }
      } catch {
        /* sin red o sin datos: aviso genérico */
      }
      const [titulo, cuerpo, abrir] = textoDeAviso(aviso);
      // Si FINC está abierta, que traiga ya lo nuevo.
      const abiertas = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const c of abiertas) c.postMessage({ type: 'BANCO_AVISO', tipo: aviso?.tipo ?? null });
      await self.registration.showNotification(titulo, {
        body: cuerpo,
        icon: './iconos/icono-180.png?v=2',
        badge: './iconos/icono-180.png?v=2',
        tag: aviso?.tipo ?? 'finc',
        data: { abrir },
      });
    })(),
  );
});

self.addEventListener('notificationclick', (evento) => {
  evento.notification.close();
  const abrir = evento.notification.data?.abrir;
  const destino = abrir === 'pendientes' ? './?abrir=pendientes' : './';
  evento.waitUntil(
    (async () => {
      const clientes = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      if (clientes.length) {
        if (abrir === 'pendientes') await clientes[0].navigate(destino).catch(() => null);
        return clientes[0].focus();
      }
      return self.clients.openWindow(destino);
    })(),
  );
});
