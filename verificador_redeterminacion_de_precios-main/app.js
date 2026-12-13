/* app.js — pantalla del autocontrol. El trabajo pesado lo hace worker.js (Python en el navegador). */
const VERSION = '2026-12-13';
const trabajador = new Worker('worker.js?v=' + VERSION);
let pedidos = 0;
const esperando = {};
let progresoActual = null;          // función que recibe (paso, pct)
let INDICE = [];                    // anexos incluidos en la página: [{archivo, ym, nombre}]
let ARCHIVOS = [];                  // Excel subidos: [{nombre, ruta, huella, prep, soloAnterior}]
let TAREAS = [];                    // qué controlar: [{archivo, n}]
let RESULTADOS = [];                // un resultado por tarea
let CONGELA = '';                   // mes desde el que congela el anticipo, si lo indicó el usuario ('AAAA-MM')
let MESES = [];                     // meses de índices que piden todos los Excel elegidos
let listo = null;                   // promesa de que Python ya cargó

trabajador.onmessage = (ev) => {
  const m = ev.data;
  if (m.tipo === 'progreso') { if (progresoActual) progresoActual(m.paso, m.pct); return; }
  const p = esperando[m.id];
  if (!p) return;
  delete esperando[m.id];
  if (m.tipo === 'listo') p.ok(m.resultado); else p.mal(new Error(m.mensaje));
};

function pedir(tipo, datos, transferir) {
  return new Promise((ok, mal) => {
    const id = ++pedidos;
    esperando[id] = { ok, mal };
    trabajador.postMessage({ id, tipo, datos }, transferir || []);
  });
}

function esc(t) { return String(t ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
const $ = (s) => document.querySelector(s);
const ymTxt = (ym) => ['ENE', 'FEB', 'MAR', 'ABR', 'MAY', 'JUN', 'JUL', 'AGO', 'SEP', 'OCT', 'NOV', 'DIC'][ym[1] - 1] + '-' + ym[0];
const ymClave = (ym) => `${ym[0]}-${String(ym[1]).padStart(2, '0')}`;

/* ---------- barra de progreso ---------- */
function mostrarProgreso(titulo) {
  $('#progreso').innerHTML = `<div class="progreso-caja">
      <div class="progreso-titulo"><span>${esc(titulo)}</span><span class="progreso-pct-total"></span></div>
      <div class="progreso-barra"><div class="progreso-relleno indeterminado" style="width:100%"></div></div>
      <div class="progreso-paso">Iniciando…</div></div>`;
  const relleno = $('#progreso .progreso-relleno'), paso = $('#progreso .progreso-paso'), pct = $('#progreso .progreso-pct-total');
  progresoActual = (t, p) => {
    if (t) paso.textContent = t;
    if (p === null || p === undefined) { relleno.classList.add('indeterminado'); relleno.style.width = '100%'; pct.textContent = ''; }
    else { relleno.classList.remove('indeterminado'); relleno.style.width = p + '%'; pct.textContent = p + '%'; }
  };
}
function ocultarProgreso() { $('#progreso').innerHTML = ''; progresoActual = null; }
function mostrarError(msg) { $('#progreso').innerHTML = `<div class="progreso-error">${esc(msg)}</div>`; progresoActual = null; bloquear(false); }
function bloquear(si) { document.querySelectorAll('#vista-inicio button').forEach(b => b.disabled = si); }

/* ---------- boletines subidos: se guardan en este navegador (IndexedDB) ---------- */
function abrirBase() {
  return new Promise((ok, mal) => {
    const r = indexedDB.open('autocontrol', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('anexos', { keyPath: 'clave' });
    r.onsuccess = () => ok(r.result);
    r.onerror = () => mal(r.error);
  });
}
async function misAnexos() {
  try {
    const db = await abrirBase();
    return await new Promise((ok) => {
      const q = db.transaction('anexos').objectStore('anexos').getAll();
      q.onsuccess = () => ok(q.result || []);
      q.onerror = () => ok([]);
    });
  } catch (e) { return []; }
}
async function guardarAnexo(a) {
  try {
    const db = await abrirBase();
    await new Promise((ok) => {
      const t = db.transaction('anexos', 'readwrite');
      t.objectStore('anexos').put({ clave: ymClave(a.ym), ym: a.ym, nombre: a.nombre, lines: a.lines });
      t.oncomplete = ok; t.onerror = ok;
    });
  } catch (e) { /* sin almacenamiento (ventana privada): se usa solo esta vez */ }
}
async function borrarAnexo(clave) {
  try {
    const db = await abrirBase();
    await new Promise((ok) => { const t = db.transaction('anexos', 'readwrite'); t.objectStore('anexos').delete(clave); t.oncomplete = ok; });
  } catch (e) {}
  pintarInfoBoletines();
}
let SUBIDOS_ESTA_VEZ = [];          // por si el navegador no deja guardar

async function mesesDisponibles() {
  const propios = (await misAnexos()).map(a => a.ym).concat(SUBIDOS_ESTA_VEZ.map(a => a.ym));
  return INDICE.map(a => a.ym).concat(propios);
}

async function pintarInfoBoletines() {
  const propios = await misAnexos();
  const inc = INDICE.map(a => a.ym);
  $('#info-boletines').textContent = INDICE.length
    ? `Índices disponibles: ${ymTxt(inc[0])} a ${ymTxt(inc[inc.length - 1])} (${INDICE.length} meses).`
    + (propios.length ? ` Boletines adicionales cargados en este navegador: ${propios.length}.` : '')
    : 'No hay boletines incluidos: cargue los que requiera la planilla.';
  $('#det-mis-boletines').hidden = !propios.length;
  $('#mis-boletines').innerHTML = propios.sort((a, b) => a.clave.localeCompare(b.clave)).map(a =>
    `<div class="fila-boletin"><span>${esc(ymTxt(a.ym))} · ${esc(a.nombre)}</span>
      <button type="button" class="link-boton" onclick="borrarAnexo('${a.clave}')">Eliminar</button></div>`).join('');
}

/* ---------- flujo ----------
   1) se suben uno o varios Excel (y, opcional, el de la redeterminación anterior)
   2) si algún Excel trae varias redeterminaciones (unificado), se elige cuáles controlar (por defecto la última)
   3) si faltan boletines del INDEC, se piden
   4) se controla cada redeterminación por separado */
const rTxt = (n) => n ? 'R' + n : 'la última';

$('#form-excel').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  bloquear(true);
  $('#paso-boletines').hidden = true;
  $('#paso-seleccion').hidden = true;
  try {
    mostrarProgreso('Preparando…');
    CONGELA = ev.target.congela.value || '';
    await listo;
    await pedir('limpiar', {});
    const lista = Array.from(ev.target.excel.files).map(f => ({ f, soloAnterior: false }))
      .concat(Array.from(ev.target.anterior.files).map(f => ({ f, soloAnterior: true })));
    ARCHIVOS = [];
    const disponibles = await mesesDisponibles();
    for (let i = 0; i < lista.length; i++) {
      const { f, soloAnterior } = lista[i];
      mostrarProgreso(`Leyendo ${f.name}` + (lista.length > 1 ? ` (${i + 1} de ${lista.length})` : '') + '…');
      const datos = await f.arrayBuffer();
      const h = await huella(datos);                  // antes de mandarlo al trabajador (después ya no se puede leer)
      const prep = await pedir('preparar', { excel: { nombre: f.name, datos }, indice: i, disponibles }, [datos]);
      ARCHIVOS.push({ nombre: f.name, ruta: prep.ruta, huella: h, prep, soloAnterior });
    }
    ocultarProgreso();
    const aControlar = ARCHIVOS.filter(a => !a.soloAnterior);
    if (aControlar.some(a => (a.prep.redets || []).length > 1)) {
      pintarSeleccion();
      $('#paso-seleccion').hidden = false;
      bloquear(false);
    } else {
      TAREAS = aControlar.map(a => ({ archivo: a, n: null }));
      await seguirConBoletines();
    }
  } catch (e) { mostrarError(e.message); }
});

function pintarSeleccion() {
  $('#lista-seleccion').innerHTML = ARCHIVOS.map((a, i) => a.soloAnterior ? '' : `<div class="fila-boletin" style="flex-wrap:wrap; gap:8px">
      <span><b>${esc(a.nombre)}</b>${a.prep.obra ? ' · ' + esc(a.prep.obra) : ''}</span>
      <span>${(a.prep.redets || []).length ? a.prep.redets.map(n => `<label style="display:inline; margin-right:12px; font-weight:normal">
        <input type="checkbox" class="sel-redet" data-a="${i}" data-n="${n}" ${n === a.prep.ultima ? 'checked' : ''}> R${n}${n === a.prep.ultima ? ' (última)' : ''}</label>`).join('')
        : '<span class="campo-ayuda">No se identificaron columnas de redeterminación. Se verificará el archivo completo.</span>'}</span></div>`).join('');
}

function marcarTodas(todas) {
  document.querySelectorAll('.sel-redet').forEach(c => {
    const a = ARCHIVOS[+c.dataset.a];
    c.checked = todas || +c.dataset.n === a.prep.ultima;
  });
}

async function confirmarSeleccion() {
  TAREAS = [];
  ARCHIVOS.forEach((a, i) => {
    if (a.soloAnterior) return;
    if (!(a.prep.redets || []).length) { TAREAS.push({ archivo: a, n: null }); return; }
    document.querySelectorAll(`.sel-redet[data-a="${i}"]`).forEach(c => { if (c.checked) TAREAS.push({ archivo: a, n: +c.dataset.n }); });
  });
  if (!TAREAS.length) { alert('Seleccione al menos una redeterminación.'); return; }
  $('#paso-seleccion').hidden = true;
  bloquear(true);
  try { await seguirConBoletines(); } catch (e) { mostrarError(e.message); }
}

async function seguirConBoletines() {
  // los meses de índices que piden los Excel elegidos, y los que todavía no están cargados
  const vistos = {}, faltan = {};
  for (const t of TAREAS) {
    for (const m of t.archivo.prep.meses) vistos[ymClave(m)] = m;
    for (const f of t.archivo.prep.faltan) faltan[ymClave(f.ym)] = f;
  }
  MESES = Object.keys(vistos).sort().map(k => vistos[k]);
  const disp = new Set((await mesesDisponibles()).map(ymClave));
  const lista = Object.keys(faltan).sort().filter(k => !disp.has(k)).map(k => faltan[k]);
  if (lista.length) {
    ocultarProgreso();
    $('#lista-faltan').innerHTML = lista.map(f => `<li><b>${esc(f.mes)}</b>: ${esc(f.boletin)}</li>`).join('');
    $('#paso-boletines').hidden = false;
    bloquear(false);
  } else {
    await analizar();
  }
}

async function subirBoletinesYControlar() {
  const input = $('#pdfs');
  if (!input.files.length) { alert('Seleccione los PDF del INDEC Informa.'); return; }
  bloquear(true);
  $('#paso-boletines').hidden = true;
  try {
    mostrarProgreso('Procesando boletines del INDEC (aprox. 1 minuto cada uno)…');
    const archivos = [];
    for (const f of input.files) archivos.push({ nombre: f.name, datos: await f.arrayBuffer() });
    const leidos = await pedir('leer_pdfs', { archivos }, archivos.map(a => a.datos));
    const errores = [];
    for (const b of leidos) {
      if (!b.ok) { errores.push(b.error); continue; }
      SUBIDOS_ESTA_VEZ.push(b);
      await guardarAnexo(b);
    }
    pintarInfoBoletines();
    if (errores.length) alert(errores.join('\n'));
    await analizar();
  } catch (e) { mostrarError(e.message); }
}

async function anexosParaControlar() {
  // para cada mes que piden las planillas: el que subió la contratista (manda) o el incluido en la página
  const propios = {};
  for (const a of (await misAnexos()).concat(SUBIDOS_ESTA_VEZ)) propios[ymClave(a.ym)] = a;
  const out = [];
  for (const ym of MESES) {
    const k = ymClave(ym);
    if (propios[k]) { out.push(propios[k]); continue; }
    const inc = INDICE.find(a => ymClave(a.ym) === k);
    if (inc) {
      const r = await fetch('anexos/' + inc.archivo + '?v=' + VERSION);
      if (r.ok) { const d = await r.json(); out.push({ ym: inc.ym, nombre: d.nombre, lines: d.lines }); }
    }
  }
  return out;
}

function anteriorDe(t) {
  // el Excel de la R(n-1) subido aparte (si lo hay). Si no, Python usa el mismo Excel cuando es unificado y trae la R(n-1)
  const n = t.n || t.archivo.prep.ultima;
  if (!n || n < 2) return null;
  const otro = ARCHIVOS.find(a => a !== t.archivo && a.prep.ultima === n - 1);
  return otro ? otro.ruta : null;
}

async function analizar() {
  bloquear(true);
  $('#paso-boletines').hidden = true;
  try {
    mostrarProgreso('Verificando…');
    const anexos = await anexosParaControlar();
    RESULTADOS = [];
    for (let i = 0; i < TAREAS.length; i++) {
      const t = TAREAS[i];
      mostrarProgreso(`Verificando ${rTxt(t.n || t.archivo.prep.ultima)} de ${t.archivo.nombre}`
        + (TAREAS.length > 1 ? ` (${i + 1} de ${TAREAS.length})` : '') + '…');
      const t0 = performance.now();
      const meses = t.archivo.prep.meses.map(ymClave);
      let res;
      try {
        res = await pedir('analizar', { congela: CONGELA, ruta: t.archivo.ruta, nombre: t.archivo.nombre, prev: anteriorDe(t), n: t.n, clave: i,
          meses: t.archivo.prep.meses, anexos: anexos.filter(a => meses.includes(ymClave(a.ym))) });
      } catch (e) {
        if (TAREAS.length === 1) throw e;
        res = { error: e.message, veredicto: { clase: 'error', titulo: 'No se pudo verificar', sub: [e.message], n: {} }, controles: [], items: [] };
      }
      res.segundos_total = Math.round((performance.now() - t0) / 1000);
      res.archivo = t.archivo.nombre;
      res.clave = String(i);
      RESULTADOS.push(res);
      if (!res.error) contar(categoria(res.veredicto), res.items, t.archivo.huella + (res.redet ? '-R' + res.redet : ''));
    }
    ocultarProgreso();
    if (RESULTADOS.length === 1) mostrarResultado(RESULTADOS[0]); else mostrarResumen();
  } catch (e) { mostrarError(e.message); }
}

/* ---------- contador de planillas controladas ----------
   Local: en este navegador (localStorage). General: si config.js trae CONTADOR_URL (Google Apps Script), se manda
   SOLO el resultado (ok / errores / avisos) y una huella del archivo para no contar dos veces el mismo; nunca el Excel. */
const URL_CONTADOR = (window.CONTADOR_URL || '').trim();

async function huella(buf) {
  try {
    const h = await crypto.subtle.digest('SHA-256', buf);
    return Array.from(new Uint8Array(h)).slice(0, 8).map(b => b.toString(16).padStart(2, '0')).join('');
  } catch (e) { return ''; }
}

function categoria(v) {
  if (v.clase === 'error') return 'errores';
  if (v.clase === 'menor') return 'avisos';   // diferencias menores para revisar
  return 'ok';                                // 'ok' y 'parcial' (sin errores); los avisos sueltos no impiden el OK
}

function leerLocal() {
  try { return Object.assign({ ok: 0, errores: 0, avisos: 0, vistos: [] }, JSON.parse(localStorage.getItem('contador') || '{}')); }
  catch (e) { return { ok: 0, errores: 0, avisos: 0, vistos: [] }; }
}

function pintarContador(t, general) {
  if (!t) return;
  const total = t.total ?? ((t.ok || 0) + (t.errores || 0) + (t.avisos || 0));
  const fmt = (n) => Number(n || 0).toLocaleString('es-AR');
  $('#c-total').textContent = fmt(total);
  $('#c-ok').textContent = fmt(t.ok);
  $('#c-errores').textContent = fmt(t.errores);
  $('#c-avisos').textContent = fmt(t.avisos);
  $('#contador-titulo').textContent = general ? 'Planillas verificadas' : 'Planillas verificadas en este equipo';
  $('#contador-nota').textContent = general
      ? ''
    : 'Planillas distintas verificadas en este equipo.';
  $('#contador').hidden = false;
}

async function totalesGenerales(params) {
  if (!URL_CONTADOR) return null;
  try {
    const r = await fetch(URL_CONTADOR + (params ? '?' + new URLSearchParams(params) : ''), { cache: 'no-store' });
    return r.ok ? await r.json() : null;
  } catch (e) { return null; }
}

async function contar(cat, items, HUELLA) {
  const l = leerLocal();
  const clave = cat + ':' + HUELLA;
  if (!HUELLA || !l.vistos.includes(clave)) {          // la misma planilla con el mismo resultado no suma dos veces
    l[cat] = (l[cat] || 0) + 1;
    if (HUELLA) l.vistos = l.vistos.concat(clave).slice(-500);
    try { localStorage.setItem('contador', JSON.stringify(l)); } catch (e) { /* navegador sin almacenamiento */ }
  }
  // Qué errores/avisos aparecieron: solo gravedad y título genérico del control (nunca celdas, valores ni nombres de obra)
  const e = (items || []).slice(0, 20).map(x => String(x.gravedad || '').charAt(0) + ':' + String(x.titulo || '').replace(/[|\d]+/g, '').trim().slice(0, 80)).join('|');
  const g = await totalesGenerales({ r: cat, h: HUELLA, v: VERSION, e: e });
  pintarContador(g || l, !!g);
}

/* Visita oculta: una vez por sesión del navegador se manda un id anónimo al azar (no es el Excel ni datos personales)
   y la versión de la página. No se muestra en pantalla; se ve en la hoja «Visitas» de la planilla de Google (CONTADOR.md). */
function paramsVisita() {
  try {
    if (sessionStorage.getItem('visita-enviada')) return null;
    let id = localStorage.getItem('vid');
    if (!id) {
      id = Array.from(crypto.getRandomValues(new Uint8Array(6))).map(b => b.toString(16).padStart(2, '0')).join('');
      localStorage.setItem('vid', id);
    }
    sessionStorage.setItem('visita-enviada', '1');
    return { visita: '1', id: id, v: VERSION };
  } catch (e) { return null; }   // navegador sin almacenamiento: no se registra
}

async function iniciarContador() {
  const g = await totalesGenerales(paramsVisita());
  if (g) pintarContador(g, true);
  else {
    const l = leerLocal();
    if (l.ok + l.errores + l.avisos > 0) pintarContador(l, false);   // vacío y sin contador general: no se muestra
  }
}

/* ---------- resultado ---------- */
// «Análisis de precios que no parten de los de la redeterminación anterior»: cada ítem se abre y muestra qué renglón cambió
function detalleAnalisis(lista) {
  return `<div class="analisis-lista">${lista.map(a => `<details class="analisis-item">
    <summary><b>Ítem ${esc(a.item)}</b> ${esc(a.desc)} <span class="campo-ayuda">· ${a.filas.length}${a.mas ? '+' : ''} renglones con diferencias · hoja ${esc(a.hoja)}</span></summary>
    <p class="campo-ayuda" style="margin:6px 0">${a.precio_dice
      ? `Precio en la planilla de costos: ${esc(a.precio_dice)}. Precio en la redeterminación anterior: ${esc(a.precio_debe)}.`
      : 'El precio del ítem en la planilla de costos coincide: la diferencia del análisis se compensa y no se refleja en el total.'}
      Se compara con la hoja «${esc(a.hoja_ant)}» del archivo anterior (su análisis ya redeterminado).</p>
    <table class="tabla-celdas"><tr><th>Renglón</th><th>Columna</th><th>Celda</th><th>Valor declarado</th><th>Valor correcto</th><th>Celda en la anterior</th></tr>
      ${a.filas.map(f => f.cambios.map((c, k) => `<tr>${k === 0 ? `<td rowspan="${f.cambios.length}">${esc(f.desc || f.seccion || '—')}${f.seccion && f.desc ? ` <span class="campo-ayuda">(${esc(f.seccion)})</span>` : ''}</td>` : ''}
        <td>${esc(c.titulo)}</td><td><b>${esc(c.celda)}</b></td><td>${esc(c.dice)}</td><td><b>${esc(c.debe)}</b></td><td>${esc(c.celda_ant)}</td></tr>`).join('')).join('')}
    </table>${a.mas ? `<div class="campo-ayuda">… y ${a.mas} renglones más.</div>` : ''}</details>`).join('')}</div>`;
}

function mostrarResumen() {
  const icono = { ok: '✔', parcial: '✔', menor: '⚠', error: '✖' };
  const h = `<div class="migas"><button type="button" class="link-boton link-azul" onclick="volver()">← Nueva verificación</button></div>
    <h1>Resultado de ${RESULTADOS.length} redeterminaciones</h1>
    <table><tr><th>Archivo</th><th>Redet.</th><th>Resultado</th><th></th></tr>
    ${RESULTADOS.map((r, i) => `<tr><td>${esc(r.archivo)}</td><td><b>${r.redet ? 'R' + r.redet : '—'}</b></td>
      <td><span class="pastilla pastilla-${r.veredicto.clase === 'parcial' ? 'ok' : r.veredicto.clase}">${icono[r.veredicto.clase] || ''} ${esc(r.veredicto.titulo)}</span>
        ${r.error ? `<div class="campo-ayuda">${esc(r.error)}</div>` : ''}</td>
      <td>${r.error ? '' : `<button type="button" class="secundario" onclick="verResultado(${i})">Ver detalle</button>`}</td></tr>`).join('')}</table>
    <p class="campo-ayuda" style="margin-top:20px">Cada redeterminación se verifica por separado. En un archivo unificado, la redeterminación anterior se toma del mismo
      archivo para verificar los precios de partida.</p>`;
  $('#vista-resultado').innerHTML = h;
  $('#vista-inicio').hidden = true;
  $('#vista-resultado').hidden = false;
  window.scrollTo(0, 0);
}

function verResultado(i) { mostrarResultado(RESULTADOS[i]); }

function mostrarResultado(r) {
  const v = r.veredicto;
  const icono = { ok: '✔', parcial: '✔', menor: '⚠', error: '✖' }[v.clase];
  const errores = r.items.filter(x => x.gravedad === 'ERROR' || x.gravedad === 'MENOR');
  const avisos = r.items.filter(x => x.gravedad === 'AVISO');
  const varios = RESULTADOS.length > 1;
  let h = `<div class="migas">${varios ? `<button type="button" class="link-boton link-azul" onclick="mostrarResumen()">← Volver al resumen</button> · ` : ''}<button type="button" class="link-boton link-azul" onclick="volver()">← Nueva verificación</button></div>
    <div class="veredicto veredicto-${v.clase}">
      <div class="veredicto-icono">${icono}</div>
      <div><div class="veredicto-titulo">${esc(v.titulo)}</div>
        <div class="veredicto-archivo">${esc(r.archivo)}${r.redet ? ' · R' + r.redet : ''}${r.obra ? ' · ' + esc(r.obra) : ''}</div>
        ${v.sub.map(s => `<div class="veredicto-sub">${esc(s)}</div>`).join('')}</div>
    </div>
    <div class="botones-resultado">
      ${errores.length ? `<button type="button" onclick="bajar('pdf', '${r.clave}', this)">Descargar informe de observaciones (PDF)</button>` : ''}
      ${r.copia && r.items.length ? `<button type="button" class="secundario" onclick="bajar('copia', '${r.clave}', this)">Descargar Excel con celdas señaladas</button>` : ''}
      <button type="button" class="secundario" onclick="volver()">Nueva verificación</button>
    </div>
    <div id="progreso-descarga"></div>
    <h2>Detalle por control</h2><table>${r.controles.map(c => `<tr><td style="width:34%">${esc(c.titulo)}</td>
      <td><span class="pastilla pastilla-${c.clase}">${esc(c.estado)}</span> <span class="campo-ayuda">${esc(c.mensaje)}</span></td></tr>`).join('')}</table>`;
  if (errores.length) {
    h += `<h2>Observaciones (${errores.length})</h2>`;
    errores.forEach((x, i) => {
      const cl = x.gravedad === 'ERROR' ? 'error' : 'menor';
      h += `<div class="tarjeta obs obs-${cl}">
        <div class="obs-cabecera"><strong>${i + 1}. ${esc(x.titulo)}</strong><span class="pastilla pastilla-${cl}">${esc(x.grav)}</span></div>
        ${x.que ? `<p style="margin:8px 0">${esc(x.que)}</p>` : ''}
        ${x.analisis && x.analisis.length ? detalleAnalisis(x.analisis) : ''}
        ${x.ubic.length && !(x.analisis && x.analisis.length) ? `<table class="tabla-celdas"><tr><th>Hoja</th><th>Celda</th><th>Valor declarado</th><th>Valor correcto</th></tr>
          ${x.ubic.slice(0, 12).map(u => `<tr><td>${esc(u.hoja)}</td><td><b>${esc(u.celda)}</b>${u.origen ? ' <span class="campo-ayuda">(celda de origen)</span>' : ''}</td>
            <td>${esc(u.dice)}</td><td><b>${esc(u.debe)}</b></td></tr>`).join('')}</table>
          ${x.ubic.length > 12 ? `<div class="campo-ayuda">… y ${x.ubic.length - 12} celdas más (detalladas en el PDF).</div>` : ''}` : ''}
        ${x.accion ? `<p class="obs-accion"><b>Acción requerida:</b> ${esc(x.accion)}</p>` : ''}
        ${x.fuente ? `<p class="campo-ayuda" style="margin:4px 0 0">Fuente: ${esc(x.fuente)}</p>` : ''}
      </div>`;
    });
  }
  if (avisos.length) {
    h += `<details class="tarjeta desplegable-tarjeta" style="margin-top:20px"><summary><b>Avisos (${avisos.length})</b>
      <span class="campo-ayuda">(no constituyen errores)</span></summary>
      ${avisos.map(x => `<div style="margin-top:12px; padding-top:10px; border-top:1px solid var(--borde)"><b>${esc(x.titulo)}</b>
        ${x.que ? `<div class="campo-ayuda" style="margin:4px 0">${esc(x.que)}</div>` : ''}
        ${x.ubic.length ? `<div class="campo-ayuda">${x.ubic.slice(0, 8).map(u => esc(u.hoja + '!' + u.celda)).join(', ')}${x.ubic.length > 8 ? ' …' : ''}</div>` : ''}</div>`).join('')}
    </details>`;
  }
  if (!r.items.length) h += `<div class="tarjeta vacio" style="margin-top:20px"><p>No se registran observaciones en los controles realizados.</p></div>`;
  h += `<p class="campo-ayuda" style="margin-top:28px">Herramienta de verificación previa. Los resultados son orientativos y no sustituyen la revisión formal de la redeterminación.
    Tiempo de procesamiento: ${r.segundos_total} s.</p>`;
  $('#vista-resultado').innerHTML = h;
  $('#vista-inicio').hidden = true;
  $('#vista-resultado').hidden = false;
  window.scrollTo(0, 0);
}

async function bajar(tipo, clave, boton) {
  boton.disabled = true;
  const caja = $('#progreso-descarga');
  caja.innerHTML = `<div class="campo-ayuda">${tipo === 'pdf' ? 'Generando informe PDF…' : 'Generando Excel señalado…'}</div>`;
  try {
    const r = await pedir(tipo, { clave });
    const url = URL.createObjectURL(new Blob([r.datos]));
    const a = document.createElement('a');
    a.href = url; a.download = r.nombre; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    caja.innerHTML = '';
  } catch (e) { caja.innerHTML = `<div class="progreso-error">${esc(e.message)}</div>`; }
  boton.disabled = false;
}

function volver() {
  $('#vista-resultado').hidden = true;
  $('#vista-inicio').hidden = false;
  $('#form-excel').reset();
  $('#paso-seleccion').hidden = true;
  $('#paso-boletines').hidden = true;
  bloquear(false);
  ocultarProgreso();
  window.scrollTo(0, 0);
}

/* ---------- arranque: Python se carga en segundo plano apenas se abre la página ---------- */
(async function arrancar() {
  try {
    const r = await fetch('anexos/indice.json?v=' + VERSION);
    INDICE = r.ok ? (await r.json()).anexos : [];
  } catch (e) { INDICE = []; }
  pintarInfoBoletines();
  iniciarContador();
  listo = pedir('iniciar', {}).catch(e => { mostrarError('No se pudo iniciar el verificador en este navegador: ' + e.message); throw e; });
})();
