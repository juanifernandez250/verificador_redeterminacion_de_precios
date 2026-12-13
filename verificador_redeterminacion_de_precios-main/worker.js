/* worker.js — corre Python (Pyodide) en segundo plano, para que la página no se congele mientras controla.
   Usa el mismo código de control que el programa de escritorio (codigo.zip). Nada sale del navegador. */
importScripts('pyodide/pyodide.js');

let py = null;
let lineaPendiente = '';
const BARRA = /^(.*?)\s*\[[#\-]+\]\s*(\d{1,3})%/;

function avisar(paso, pct) { postMessage({ tipo: 'progreso', paso, pct }); }

function salida(texto) {
  // el código imprime barras de progreso ("... [####----] 40% (2/5)") con \r: se convierten en avance real
  for (const parte of texto.split(/(\r|\n)/)) {
    if (parte === '\r' || parte === '\n') {
      const t = lineaPendiente.trim();
      lineaPendiente = '';
      if (!t || /^[=#-]/.test(t)) continue;
      const m = t.match(BARRA);
      if (m) avisar(m[1].trim() || 'Controlando…', parseInt(m[2], 10));
      else if (t.startsWith('>>> ')) avisar(t.slice(4), null);
      else if (/página\s+\d+\s*\/\s*\d+/i.test(t)) {
        const p = t.match(/página\s+(\d+)\s*\/\s*(\d+)/i);
        avisar(t, Math.round(100 * p[1] / p[2]));
      } else avisar(t, null);
    } else if (parte) lineaPendiente += parte;
  }
}

async function bajar(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`No pude descargar ${url} (${r.status})`);
  return new Uint8Array(await r.arrayBuffer());
}

async function iniciar() {
  avisar('Iniciando el verificador… (la primera carga puede demorar)', 5);
  py = await loadPyodide({ indexURL: new URL('pyodide/', self.location.href).href });
  py.setStdout({ write: (buf) => { salida(new TextDecoder().decode(buf)); return buf.length; } });
  py.setStderr({ write: (buf) => buf.length });
  avisar('Iniciando el verificador…', 30);
  await py.loadPackage(['cryptography', 'pillow', 'charset-normalizer', 'xlrd'], { messageCallback: () => {} });
  const ruedas = ['et_xmlfile-2.0.0-py3-none-any.whl', 'openpyxl-3.1.5-py2.py3-none-any.whl',
    'pdfminer_six-20260107-py3-none-any.whl', 'pdfplumber-0.11.10-py3-none-any.whl', 'reportlab-5.0.1-py3-none-any.whl'];
  let i = 0;
  for (const w of ruedas) {
    avisar('Iniciando el verificador…', 40 + Math.round(40 * (i++) / ruedas.length));
    py.unpackArchive(await bajar('wheels/' + w), 'zip', { extractDir: '/lib/python3.12/site-packages' });
  }
  avisar('Iniciando el verificador…', 85);
  py.FS.mkdirTree('/app'); py.FS.mkdirTree('/datos/anexos'); py.FS.mkdirTree('/salida');
  // la versión viene en la dirección del worker (worker.js?v=...): así el navegador no usa un codigo.zip viejo guardado
  const version = new URLSearchParams(self.location.search).get('v') || String(Date.now());
  py.unpackArchive(await bajar('codigo.zip?v=' + encodeURIComponent(version)), 'zip', { extractDir: '/app' });
  await py.runPythonAsync(`import sys; sys.path.insert(0, '/app'); import web_control as wc`);
  avisar('Listo', 100);
}

function limpiarCarpeta(dir) {
  for (const f of py.FS.readdir(dir)) if (f !== '.' && f !== '..') py.FS.unlink(dir + '/' + f);
}

const acciones = {
  async iniciar() { await iniciar(); return { ok: true }; },

  async limpiar() {
    // empieza un control nuevo: se borran los Excel y los resultados anteriores
    for (const f of py.FS.readdir('/datos')) {
      if (/\.(xlsx|xlsm|xls)$/i.test(f)) py.FS.unlink('/datos/' + f);
    }
    py.runPython('wc.olvidar()');
    return { ok: true };
  },

  async preparar({ excel, indice, disponibles }) {
    // cada Excel se guarda con su número adelante, para poder tener varios a la vez
    const ruta = `/datos/${indice}_` + excel.nombre.replace(/[\\/]/g, '_');
    py.FS.writeFile(ruta, new Uint8Array(excel.datos));
    avisar(`Leyendo ${excel.nombre}…`, null);
    py.globals.set('ARG_EXCEL', ruta);
    py.globals.set('ARG_DISP', JSON.stringify(disponibles));
    const r = JSON.parse(py.runPython('wc.preparar(ARG_EXCEL, ARG_DISP)'));
    r.ruta = ruta;
    return r;
  },

  async leer_pdfs({ archivos }) {
    const leidos = [];
    for (const a of archivos) {
      const ruta = '/datos/' + a.nombre.replace(/[\\/]/g, '_');
      py.FS.writeFile(ruta, new Uint8Array(a.datos));
      avisar(`Leyendo el boletín ${a.nombre}…`, 0);
      py.globals.set('ARG_PDF', ruta);
      leidos.push(JSON.parse(py.runPython('wc.leer_boletin_pdf(ARG_PDF)')));
      py.FS.unlink(ruta);
    }
    return leidos;
  },

  async analizar({ ruta, nombre, prev, n, clave, meses, anexos, congela }) {
    // anexos: [{ym, nombre, lines}] (los incluidos en la página y los que subió la contratista)
    // n: qué redeterminación del Excel (null = la última); prev: ruta del Excel de la R(n-1) si se subió aparte
    limpiarCarpeta('/datos/anexos');
    const rutas = [];
    for (const a of anexos) {
      const r = `/datos/anexos/${a.ym[0]}-${String(a.ym[1]).padStart(2, '0')}.json`;
      py.FS.writeFile(r, JSON.stringify({ nombre: a.nombre, lines: a.lines }));
      rutas.push(r);
    }
    py.globals.set('ARG_EXCEL', ruta);
    py.globals.set('ARG_RUTAS', JSON.stringify(rutas));
    py.globals.set('ARG_MESES', JSON.stringify(meses));
    py.globals.set('ARG_PREV', prev || null);
    py.globals.set('ARG_NOMBRE', nombre);
    py.globals.set('ARG_N', n || null);
    py.globals.set('ARG_CLAVE', String(clave));
    py.globals.set('ARG_CONGELA', congela || '');
    return JSON.parse(py.runPython('wc.analizar(ARG_EXCEL, ARG_RUTAS, ARG_MESES, ARG_PREV, ARG_NOMBRE, ARG_N, ARG_CLAVE, ARG_CONGELA)'));
  },

  async pdf({ clave }) {
    limpiarCarpeta('/salida');
    py.globals.set('ARG_CLAVE', String(clave));
    const ruta = py.runPython(`wc.pdf_observaciones('/salida', ARG_CLAVE)`);
    const datos = py.FS.readFile(ruta);
    return { nombre: ruta.split('/').pop(), datos: datos.buffer };
  },

  async copia({ clave }) {
    limpiarCarpeta('/salida');
    avisar('Generando Excel señalado…', null);
    py.globals.set('ARG_CLAVE', String(clave));
    const ruta = py.runPython(`wc.copia_anotada('/salida', ARG_CLAVE)`);
    const datos = py.FS.readFile(ruta);
    return { nombre: ruta.split('/').pop(), datos: datos.buffer };
  },
};

onmessage = async (ev) => {
  const { id, tipo, datos } = ev.data;
  try {
    const resultado = await acciones[tipo](datos || {});
    const transferir = resultado && resultado.datos instanceof ArrayBuffer ? [resultado.datos] : [];
    postMessage({ tipo: 'listo', id, resultado }, transferir);
  } catch (e) {
    let msg = String(e && e.message || e);
    const m = msg.match(/(ErrorVerificacion|Error): ([^\n]+)\s*$/);
    if (m) msg = m[2];
    postMessage({ tipo: 'error', id, mensaje: msg });
  }
};
