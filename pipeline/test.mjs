// Tests del pipeline: node --test pipeline/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { emparejar, fechaCongreso, fechaIso, postura, recuentoPorGrupo, referenciaNormativa, registroLey, resultadoOficial } from './lib.mjs';

const fx = JSON.parse(readFileSync(new URL('./fixtures/votacion-oficial.json', import.meta.url)));
const dataset = JSON.parse(readFileSync(new URL('../docs/data/dataset.json', import.meta.url)));

test('fechas', () => {
  assert.equal(fechaIso('16/9/2026'), '2026-09-16');
  assert.equal(fechaCongreso('2026-09-16'), '16/09/2026');
});

test('referencia normativa', () => {
  assert.equal(referenciaNormativa('Real Decreto-ley 17/2026, de 23 de junio'), 'rdl 17/2026');
  assert.equal(referenciaNormativa('Convalidación del Real Decreto-ley 5/2025'), 'rdl 5/2025');
  assert.equal(referenciaNormativa('Proyecto de Ley de Movilidad Sostenible'), null);
});

test('el recuento por grupo suma exactamente los totales oficiales', () => {
  const r = recuentoPorGrupo(fx.data.votaciones);
  const suma = (k) => Object.values(r).reduce((s, g) => s + g[k], 0);
  assert.equal(suma('si'), fx.data.totales.afavor);
  assert.equal(suma('no'), fx.data.totales.enContra);
  assert.equal(suma('abstencion'), fx.data.totales.abstenciones);
  assert.equal(suma('novota'), fx.data.totales.noVotan);
});

test('postura del grupo', () => {
  assert.equal(postura({ si: 10, no: 0, abstencion: 0, novota: 1 }), 'si');
  assert.equal(postura({ si: 4, no: 4, abstencion: 1, novota: 0 }), 'dividido');
  assert.equal(postura({ si: 5, no: 2, abstencion: 0, novota: 0 }), 'dividido'); // 71 % < 75 %
  assert.equal(postura({ si: 0, no: 0, abstencion: 0, novota: 3 }), 'novota');
});

test('resultado: mayoría absoluta en votación de conjunto de ley orgánica', () => {
  const info = { textoExpediente: 'Proposición de Ley Orgánica X', tituloSubGrupo: 'Votación de conjunto.' };
  assert.equal(resultadoOficial(info, { afavor: 175, enContra: 30, asentimiento: 'No' }, true), false);
  assert.equal(resultadoOficial(info, { afavor: 176, enContra: 30, asentimiento: 'No' }, false), true);
  assert.equal(resultadoOficial({ textoExpediente: 'Ley X' }, { afavor: 167, enContra: 176, asentimiento: 'No' }, true), false);
});

test('emparejar elige la votación correcta y descarta las ajenas', () => {
  const oficial = { url: fx.url, informacion: fx.data.informacion, totales: fx.data.totales, recuento: recuentoPorGrupo(fx.data.votaciones) };
  const otra = {
    url: 'x',
    informacion: { textoExpediente: 'Real Decreto-ley 99/2026, de otra cosa', fecha: '16/9/2026' },
    totales: { afavor: 1, enContra: 2, abstenciones: 3 },
    recuento: {},
  };
  const ley = {
    id: 'pnl',
    tituloOficial: fx.data.informacion.textoExpediente,
    fecha: '2026-09-16',
    totales: { si: 170, no: 177, abstencion: 0 },
    categoria: 'migracion',
    urlApp: 'https://www.elcongresoentumano.es/ley/x',
  };
  const m = emparejar(ley, [otra, oficial]);
  assert.equal(m.votacion.url, fx.url);
  const reg = registroLey(ley, m);
  assert.equal(reg.fuenteVotos, 'congreso');
  assert.equal(reg.totales.si, 170);
  assert.equal(reg.aprobada, false);
  assert.equal(emparejar({ ...ley, tituloOficial: 'Ley de algo completamente distinto', totales: {} }, [otra]), null);
});

test('dataset publicado: coherente y con atribución', () => {
  assert.equal(dataset.version, 1);
  assert.equal(dataset.fuentes.ecetm.licencia, 'CC BY 4.0');
  assert.ok(dataset.fuentes.congreso.condiciones.includes('aviso-legal'));
  for (const l of dataset.leyes) {
    assert.ok(l.tema && l.titulo && l.fecha && l.fichaECETM, l.id);
    if (l.fuenteVotos === 'congreso') {
      assert.ok(l.oficial.url.startsWith('https://www.congreso.es/webpublica/opendata/votaciones/'), l.id);
      for (const k of ['si', 'no', 'abstencion', 'novota']) {
        const suma = Object.values(l.grupos).reduce((s, g) => s + g[k], 0);
        assert.equal(suma, l.totales[k], `${l.id} ${k}`);
      }
    }
  }
});

test('agenda: las correcciones sustituyen o añaden votaciones y las caducadas se retiran', async () => {
  const { aplicarCorrecciones, descartarCaducadas, hoyMadrid } = await import('./diputados.mjs');
  const items = [
    { id: 'a', fecha: '2026-11-18', titulo: 'A', estado: 'pendiente', a_favor: null },
    { id: 'b', fecha: '2026-11-18', titulo: 'B', estado: 'votada', a_favor: 10, en_contra: 2, abstenciones: 0 },
    { id: 'c', fecha: '2026-11-10', titulo: 'C', estado: 'prevista' },
    { id: 'd', fecha: '2026-12-10', titulo: 'D', estado: 'prevista' },
  ];
  const corr = [
    { id: 'a', fecha: '2026-11-18', titulo: 'A', estado: 'votada', aprobada: true, fuente: 'https://www.boe.es/x' },
    { id: 'e', fecha: '2026-11-18', titulo: 'E', estado: 'votada', aprobada: true, fuente: 'https://www.boe.es/y' },
  ];
  const r = descartarCaducadas(aplicarCorrecciones(items, corr), '2026-12-03');
  assert.deepEqual(r.map((p) => p.id), ['d', 'a', 'b', 'e']);
  assert.equal(r.find((p) => p.id === 'a').estado, 'votada');
  assert.equal(r.find((p) => p.id === 'b').a_favor, 10);
  assert.equal(hoyMadrid(new Date('2026-12-02T23:30:00Z')), '2026-12-03');
});

test('BOE: decretos-ley, convalidaciones de la Diputación Permanente y disolución', async () => {
  const { extraerSumario, completarDesdeTexto, agendaDesdeBOE, legislaturaDesdeBOE, ESTADO_PENDIENTE_CONVALIDACION } = await import('./boe.mjs');
  const { combinarConBOE } = await import('./diputados.mjs');
  const sumario = (deps) => ({ data: { sumario: { diario: [{ seccion: [{ codigo: '1', departamento: deps }] }] } } });
  const it = (id, titulo) => ({ identificador: id, titulo, url_html: `h/${id}`, url_pdf: { texto: `p/${id}` }, url_xml: `x/${id}` });
  const d1 = extraerSumario(sumario([
    { nombre: 'JEFATURA DEL ESTADO', epigrafe: [{ item: [it('A1', 'Real Decreto-ley 35/2026, de 10 de noviembre, de medidas urgentes para familias.'), it('A2', 'Real Decreto-ley 40/2026, de 1 de diciembre, de algo nuevo.')] }] },
    { nombre: 'MINISTERIO X', epigrafe: { item: it('A3', 'Real Decreto 9/2026, de 1 de enero, otra cosa.') } },
  ]));
  assert.deepEqual(d1.map((x) => x.tipo), ['rdl', 'rdl']);
  const d2 = extraerSumario(sumario([{ nombre: 'CORTES GENERALES', epigrafe: { item: [it('B1', 'Resolución de 18 de noviembre de 2026, del Congreso de los Diputados, por la que se ordena la publicación del Acuerdo de convalidación del Real Decreto-ley 35/2026, de 10 de noviembre, de medidas urgentes para familias.'), it('B2', 'Resolución de 26 de febrero de 2026, del Congreso de los Diputados, por la que se ordena la publicación del Acuerdo de derogación del Real Decreto-ley 2/2026, de 3 de febrero, de financiación.')] } }]));
  completarDesdeTexto(d2[0], '<p>la Diputación Permanente del Congreso de los Diputados, en su sesión del día de hoy, acordó convalidar</p>');
  completarDesdeTexto(d2[1], '<p>el Congreso de los Diputados, en su sesión del día de hoy, acordó derogar</p>');
  const dis = extraerSumario(sumario([{ nombre: 'JEFATURA DEL ESTADO', epigrafe: { item: it('C1', 'Real Decreto 806/2026, de 5 de octubre, de disolución del Congreso de los Diputados y del Senado y de convocatoria de elecciones.') } }]))[0];
  completarDesdeTexto(dis, '<p>que se celebrarán el domingo 29 de noviembre de 2026.</p><p>se reunirán, en sesiones constitutivas, el día 23 de diciembre, a las diez horas.</p>');
  assert.equal(dis.elecciones, '2026-11-29');
  assert.equal(dis.constitucion, '2026-12-23');
  const items = [...d1.map((x) => ({ ...x, publicado: '2026-11-11' })), ...d2.map((x) => ({ ...x, publicado: '2026-11-20' })), { ...dis, publicado: '2026-10-06' }];
  const agenda = agendaDesdeBOE(items);
  const r35 = agenda.find((p) => p.id === 'rdl-35-2026');
  assert.equal(r35.estado, 'votada');
  assert.equal(r35.aprobada, true);
  assert.equal(r35.fecha, '2026-11-18');
  assert.equal(r35.organo, 'Diputación Permanente');
  assert.equal(agenda.find((p) => p.id === 'rdl-2-2026').aprobada, false);
  assert.equal(agenda.find((p) => p.id === 'rdl-40-2026').estado, ESTADO_PENDIENTE_CONVALIDACION);
  // La agenda de El Congreso en tu mano marca el 35 como pendiente: prevalece el BOE.
  const comb = combinarConBOE([{ id: 'rdl-35-2026', fecha: '2026-11-18', estado: 'pendiente', titulo: 't' }, { id: 'rdl-40-2026', fecha: '2026-12-10', estado: 'prevista', titulo: 't' }], agenda, '2026-12-03');
  assert.equal(comb.find((p) => p.id === 'rdl-35-2026').estado, 'votada');
  assert.equal(comb.find((p) => p.id === 'rdl-40-2026').estado, 'prevista');
  const leg = legislaturaDesdeBOE(items, '2026-12-03');
  assert.equal(leg.disuelta, true);
  assert.match(leg.aviso, /se celebraron el 29 de noviembre/);
  assert.equal(legislaturaDesdeBOE(items, '2026-12-23'), null);
});

test('vigilancia: avisa de fuentes caídas más de 6 h y no de fallos puntuales', async () => {
  const { calcularAlertas } = await import('./vigilar.mjs');
  const ahora = new Date('2026-12-03T12:00:00Z').getTime();
  const base = { comprobado: '2026-12-03', ecetmDatosHasta: '2026-11-12', cortesDisueltas: true, pendientesDeConvalidacion: [] };
  const ok = calcularAlertas({ ahora, dataset: { generado: '2026-12-03T11:00:00Z' }, salud: { ...base, fuentes: { boe: { estado: 'ok', desde: '2026-12-01T00:00:00Z' }, congreso: { estado: 'error', desde: '2026-12-03T09:00:00Z' } } } });
  assert.deepEqual(ok, []);
  const mal = calcularAlertas({ ahora, dataset: { generado: '2026-12-02T11:00:00Z' }, fallo: true, salud: { ...base, ecetmDatosHasta: '2026-11-01', cortesDisueltas: false, pendientesDeConvalidacion: [{ id: 'rdl-1-2026', publicado: '2026-10-01' }], fuentes: { congreso: { estado: 'error', desde: '2026-11-26T21:35:00Z', mensaje: 'HTTP 403' } } } });
  assert.equal(mal.length, 5);
  assert.ok(mal.some((a) => a.includes('congreso.es') && a.includes('HTTP 403')));
});

test('BOE: sumario extraordinario con los hijos dentro de «texto»', async () => {
  const { extraerSumario } = await import('./boe.mjs');
  const json = { data: { sumario: { diario: [
    { numero: '244', seccion: [{ codigo: '1', departamento: [] }] },
    { numero: '245', seccion: { codigo: '1', texto: { departamento: { nombre: 'CORTES GENERALES', texto: { epigrafe: [{ item: [
      { identificador: 'BOE-A-2026-20526', titulo: 'Resolución de 2 de octubre de 2026, del Congreso de los Diputados, por la que se ordena la publicación del Acuerdo de derogación del Real Decreto-ley 26/2026, de 29 de septiembre, de vivienda.', url_pdf: { texto: 'p' }, url_html: 'h', url_xml: 'x' },
    ] }] } } } } },
  ] } } };
  const r = extraerSumario(json);
  assert.equal(r.length, 1);
  assert.equal(r[0].tipo, 'resolucion');
});
