import { renderMarkdown, escapeHtml } from './markdown.js';

const $ = (id) => document.getElementById(id);
const MAX_SIDE = 2000; // lado maior, em px, das imagens enviadas às APIs
const MAX_REPORT_IMAGES = 16;
const SETTINGS_KEY = 'laudos.settings';

const state = { files: [], config: null, busy: false, last: null };
let settings = { geminiKey: '', pplxKey: '', geminiModel: '', orchModel: '', reviewModel: '', sendImages: true, clinic: '', doctor: '', crm: '' };

// ---------- servidor ----------

async function api(path, body) {
  const res = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', 'x-gemini-key': settings.geminiKey, 'x-perplexity-key': settings.pplxKey },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `Erro ${res.status}`);
  return json;
}

// ---------- configurações ----------

function loadSettings() {
  try {
    Object.assign(settings, JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}'));
  } catch {
    // configuração corrompida: segue com os padrões
  }
  const d = state.config.defaults;
  settings.geminiModel ||= d.geminiModel;
  settings.orchModel ||= d.orchestratorModel;
  settings.reviewModel ||= d.reviewModel;
}

const FIELDS = ['geminiKey', 'pplxKey', 'geminiModel', 'orchModel', 'reviewModel', 'clinic', 'doctor', 'crm'];

function openSettings() {
  for (const f of FIELDS) $(f).value = settings[f] || '';
  $('sendImages').checked = settings.sendImages;
  $('geminiKeyHint').textContent = state.config.hasGeminiKey ? '(há uma chave no servidor; deixe em branco para usá-la)' : '';
  $('pplxKeyHint').textContent = state.config.hasPerplexityKey ? '(há uma chave no servidor; deixe em branco para usá-la)' : '';
  $('modelsMsg').textContent = '';
  $('settings').showModal();
}

function readSettingsForm() {
  for (const f of FIELDS) settings[f] = $(f).value.trim();
  settings.sendImages = $('sendImages').checked;
}

function saveSettings() {
  readSettingsForm();
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  refreshSetup();
  if (state.last) fillHeader();
}

async function loadModels() {
  readSettingsForm();
  const msg = $('modelsMsg');
  msg.textContent = 'Carregando…';
  const fill = (id, models) => ($(id).innerHTML = models.map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.label)}</option>`).join(''));
  const results = await Promise.allSettled([api('/api/models/gemini'), api('/api/models/orchestrator')]);
  const parts = [];
  if (results[0].status === 'fulfilled') fill('geminiModels', results[0].value.models), parts.push(`Gemini: ${results[0].value.models.length}`);
  else parts.push(`Gemini: ${results[0].reason.message}`);
  if (results[1].status === 'fulfilled') fill('orchModels', results[1].value.models), parts.push(`Orchestrator: ${results[1].value.models.length}`);
  else parts.push(`Orchestrator: ${results[1].reason.message}`);
  msg.textContent = parts.join(' · ');
}

function refreshSetup() {
  const missing = [];
  if (!settings.geminiKey && !state.config.hasGeminiKey) missing.push('a chave do Gemini');
  if (!settings.pplxKey && !state.config.hasPerplexityKey) missing.push('a chave do Perplexity');
  if (!settings.orchModel) missing.push('o modelo do Orchestrator');
  const b = $('setupBanner');
  b.hidden = !missing.length;
  b.textContent = missing.length ? `Antes de começar, abra Configurações e informe ${missing.join(', ')}.` : '';
  refreshGenerate();
}

// ---------- arquivos ----------

const readDataUrl = (blob) =>
  new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });

async function prepare(file) {
  if (file.type === 'application/pdf') {
    const url = await readDataUrl(file);
    return { mime: 'application/pdf', data: url.split(',')[1], thumb: null };
  }
  let bmp;
  try {
    bmp = await createImageBitmap(file);
  } catch {
    throw new Error('Formato não suportado pelo navegador. Use JPG, PNG ou PDF.');
  }
  const scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bmp.width * scale);
  canvas.height = Math.round(bmp.height * scale);
  canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
  const url = canvas.toDataURL('image/jpeg', 0.9);
  return { mime: 'image/jpeg', data: url.split(',')[1], thumb: url };
}

let nextId = 1;
const queue = [];
let running = 0;

function addFiles(list) {
  for (const file of list) {
    const item = { id: nextId++, name: file.name, file, status: 'lendo', exam: null, error: '' };
    state.files.push(item);
    queue.push(item);
  }
  renderExams();
  pump();
}

function pump() {
  while (running < 3 && queue.length) {
    const item = queue.shift();
    running++;
    classify(item).finally(() => {
      running--;
      pump();
    });
  }
}

async function classify(item) {
  try {
    if (!item.data) Object.assign(item, await prepare(item.file));
    item.status = 'lendo';
    renderExams();
    const { exam } = await api('/api/classify', { model: settings.geminiModel, file: { mime: item.mime, data: item.data } });
    item.exam = { medidas: [], ...exam };
    item.status = 'ok';
  } catch (e) {
    item.status = 'erro';
    item.error = e.message;
  }
  if (!state.files.includes(item)) return;
  renderExams();
  autofillPatient();
}

const norm = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').replace(/[^a-zA-Z ]/g, ' ').replace(/\s+/g, ' ').trim().toUpperCase();

function autofillPatient() {
  const done = state.files.filter((f) => f.exam);
  const names = new Map();
  for (const f of done) {
    const n = (f.exam.paciente_nome || '').trim();
    if (!n) continue;
    const k = norm(n);
    names.set(k, { name: n, count: (names.get(k)?.count || 0) + 1 });
  }
  const ranked = [...names.values()].sort((a, b) => b.count - a.count);
  if (ranked[0] && !$('patientName').dataset.touched) $('patientName').value = ranked[0].name;
  const dob = done.map((f) => f.exam.data_nascimento).find((d) => /^\d{4}-\d{2}-\d{2}$/.test(d || ''));
  if (dob && !$('patientDob').value) $('patientDob').value = dob;
  const pid = done.map((f) => f.exam.paciente_id).find(Boolean);
  if (pid && !$('patientId').value) $('patientId').value = pid;

  const mix = $('mixBanner');
  mix.hidden = ranked.length < 2;
  if (ranked.length > 1) mix.textContent = `Atenção: os exames trazem nomes diferentes (${ranked.map((r) => r.name).join(' · ')}). Confira se todos são do mesmo paciente.`;
  refreshGenerate();
}

function renderExams() {
  const types = state.config.examTypes;
  $('exams').innerHTML = state.files
    .map((f) => {
      const thumb = f.thumb ? `<img class="thumb" src="${f.thumb}" alt="">` : `<div class="thumb">${f.mime === 'application/pdf' ? 'PDF' : '…'}</div>`;
      let body;
      if (f.status === 'ok') {
        const e = f.exam;
        const conf = e.confianca < 0.6 ? ' · leitura com baixa confiança, confira' : '';
        body = `
          <select data-k="tipo_exame">${types.map((t) => `<option${t === e.tipo_exame ? ' selected' : ''}>${escapeHtml(t)}</option>`).join('')}</select>
          <input type="date" data-k="data_exame" value="${/^\d{4}-\d{2}-\d{2}$/.test(e.data_exame || '') ? e.data_exame : ''}" title="Data do exame">
          <select data-k="olho">${['OD', 'OE', 'AO', 'indeterminado'].map((o) => `<option${o === e.olho ? ' selected' : ''}>${o}</option>`).join('')}</select>
          <textarea data-k="achados" rows="3" title="Leitura preliminar">${escapeHtml(e.achados || '')}</textarea>
          <div class="state">${escapeHtml([e.equipamento, e.paciente_nome && `Nome no exame: ${e.paciente_nome}`].filter(Boolean).join(' · '))}${conf}</div>`;
      } else if (f.status === 'erro') {
        body = `<div class="state">${escapeHtml(f.error)} <button class="btn ghost" data-retry>Tentar de novo</button></div>`;
      } else {
        body = `<div class="state">Lendo o exame…</div>`;
      }
      return `<div class="exam ${f.status === 'erro' ? 'error' : ''}" data-id="${f.id}">${thumb}
        <div class="fields"><div class="fname">${escapeHtml(f.name)}</div>${body}</div>
        <button class="remove" data-remove title="Remover" aria-label="Remover ${escapeHtml(f.name)}">×</button></div>`;
    })
    .join('');
  refreshGenerate();
}

function refreshGenerate() {
  const ready = state.files.some((f) => f.status === 'ok');
  const pending = state.files.some((f) => f.status === 'lendo');
  $('generate').disabled = state.busy || !ready || pending || !$('setupBanner').hidden;
}

// ---------- geração ----------

function setStatus(text, error = false) {
  $('status').textContent = text;
  $('status').classList.toggle('error', error);
}

function ageFrom(dob) {
  if (!dob) return '';
  const b = new Date(dob + 'T00:00:00');
  const now = new Date();
  let a = now.getFullYear() - b.getFullYear();
  if (now < new Date(now.getFullYear(), b.getMonth(), b.getDate())) a--;
  return a >= 0 && a < 130 ? `${a} anos` : '';
}

const byDate = (a, b) => (a.exam.data_exame || '9999').localeCompare(b.exam.data_exame || '9999');

async function generate() {
  const used = state.files.filter((f) => f.status === 'ok').sort(byDate);
  const input = {
    exams: used.map((f) => f.exam),
    context: $('context').value,
    treatment: $('treatment').value,
    age: ageFrom($('patientDob').value),
    pages: $('pages').value,
  };
  const images = settings.sendImages ? used.filter((f) => f.mime !== 'application/pdf').slice(0, MAX_REPORT_IMAGES).map((f) => ({ mime: f.mime, data: f.data })) : [];

  state.busy = true;
  refreshGenerate();
  $('reportWrap').hidden = true;
  try {
    setStatus(`Redigindo o laudo com ${settings.orchModel}…`);
    const report = await api('/api/report', { ...input, model: settings.orchModel, images });
    const notes = [];
    if (report.warning) notes.push(report.warning);
    const imageCount = used.filter((f) => f.mime !== 'application/pdf').length;
    if (settings.sendImages && imageCount > MAX_REPORT_IMAGES) notes.push(`Foram anexadas ao Perplexity as ${MAX_REPORT_IMAGES} primeiras imagens; as demais entraram pela leitura do Gemini.`);
    state.last = { input, used, report, review: null, notes };
    if ($('withReview').checked) await runReview();
    showReport();
    setStatus('Laudo pronto. Revise o texto antes de imprimir.');
  } catch (e) {
    setStatus(e.message, true);
  } finally {
    state.busy = false;
    refreshGenerate();
  }
}

async function runReview() {
  const { input, report } = state.last;
  setStatus(`Revisando a literatura com ${settings.reviewModel}…`);
  try {
    state.last.review = await api('/api/review', { report: report.markdown, treatment: input.treatment, age: input.age, pages: input.pages, model: settings.reviewModel });
    state.last.reviewError = '';
  } catch (e) {
    state.last.reviewError = `A revisão da literatura falhou: ${e.message}`;
  }
}

// ---------- documento ----------

const brDate = (iso) => (/^\d{4}-\d{2}-\d{2}$/.test(iso || '') ? iso.split('-').reverse().join('/') : '');

function fillHeader() {
  const { used } = state.last;
  $('docClinic').textContent = settings.clinic;
  $('docDate').textContent = new Date().toLocaleDateString('pt-BR', { day: 'numeric', month: 'long', year: 'numeric' });
  const dob = $('patientDob').value;
  const dates = [...new Set(used.map((f) => f.exam.data_exame).filter((d) => brDate(d)))].sort().map(brDate);
  const cells = [
    ['Paciente', $('patientName').value.trim() || 'Não identificado', 'wide'],
    ['Nascimento', dob ? `${brDate(dob)} (${ageFrom(dob)})` : '', ''],
    ['Prontuário', $('patientId').value.trim(), ''],
    ['Exames analisados', String(used.length), ''],
    ['Datas dos exames', dates.join(', ') || 'Não identificadas', 'wide'],
  ].filter((c) => c[1]);
  $('docPatient').innerHTML = cells.map(([k, v, cls]) => `<div class="${cls}"><dt>${k}</dt><dd>${escapeHtml(v)}</dd></div>`).join('');
  $('docDoctor').innerHTML = [settings.doctor, settings.crm].filter(Boolean).map(escapeHtml).join('<br>') || 'Médico responsável';
}

function refLine(r) {
  let host = '';
  try {
    host = new URL(r.url).hostname.replace(/^www\./, '');
  } catch {
    // fonte sem URL válida
  }
  const year = (r.date || '').slice(0, 4);
  const head = [r.title || host || r.url, year].filter(Boolean).map(escapeHtml).join('. ');
  return `<li>${head}. ${r.url ? `<a href="${escapeHtml(r.url)}">${escapeHtml(r.url)}</a>` : ''}</li>`;
}

function showReport() {
  const { report, review, reviewError, notes } = state.last;
  fillHeader();
  $('laudoBody').innerHTML = renderMarkdown(report.markdown);
  $('reviewSection').hidden = !review;
  if (review) {
    $('reviewBody').innerHTML = renderMarkdown(review.markdown);
    $('refs').innerHTML = review.references.map(refLine).join('');
  }
  const all = [...notes, reviewError].filter(Boolean);
  if (review && !review.references.length) all.push('A revisão voltou sem fontes rastreáveis. Não use o texto sem conferir as afirmações.');
  $('reportBanner').hidden = !all.length;
  $('reportBanner').textContent = all.join(' ');
  $('redoReview').hidden = !$('withReview').checked;
  $('reportWrap').hidden = false;
  countPages();
  $('reportWrap').scrollIntoView({ behavior: 'smooth' });
}

function countPages() {
  const sheet = $('sheet');
  const mm = sheet.getBoundingClientRect().width / 210;
  const cs = getComputedStyle(sheet);
  const content = sheet.scrollHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
  const pages = content / ((297 - 38) * mm);
  const el = $('pageCount');
  el.textContent = `≈ ${pages.toFixed(1).replace('.', ',')} páginas`;
  el.classList.toggle('over', pages > 5);
  el.title = pages > 5 ? 'Acima do limite de 5 páginas: reduza a extensão ou edite o texto.' : '';
}

// ---------- eventos ----------

function wire() {
  const drop = $('drop');
  for (const ev of ['dragenter', 'dragover']) drop.addEventListener(ev, (e) => (e.preventDefault(), drop.classList.add('over')));
  for (const ev of ['dragleave', 'drop']) drop.addEventListener(ev, (e) => (e.preventDefault(), drop.classList.remove('over')));
  drop.addEventListener('drop', (e) => addFiles(e.dataTransfer.files));
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());
  $('fileInput').addEventListener('change', (e) => (addFiles(e.target.files), (e.target.value = '')));

  $('exams').addEventListener('input', (e) => {
    const k = e.target.dataset.k;
    const f = state.files.find((x) => x.id == e.target.closest('.exam')?.dataset.id);
    if (k && f?.exam) f.exam[k] = e.target.value;
  });
  $('exams').addEventListener('click', (e) => {
    const f = state.files.find((x) => x.id == e.target.closest('.exam')?.dataset.id);
    if (!f) return;
    if (e.target.matches('[data-remove]')) {
      state.files = state.files.filter((x) => x !== f);
      renderExams();
      autofillPatient();
    } else if (e.target.matches('[data-retry]')) {
      f.status = 'lendo';
      queue.push(f);
      renderExams();
      pump();
    }
  });

  $('patientName').addEventListener('input', (e) => (e.target.dataset.touched = '1'));
  $('generate').addEventListener('click', generate);
  $('redoReview').addEventListener('click', async () => {
    state.busy = true;
    $('redoReview').disabled = true;
    await runReview();
    state.busy = false;
    $('redoReview').disabled = false;
    showReport();
    setStatus('');
  });
  $('print').addEventListener('click', () => window.print());
  for (const id of ['laudoBody', 'reviewBody', 'refs']) $(id).addEventListener('input', countPages);

  $('openSettings').addEventListener('click', openSettings);
  $('loadModels').addEventListener('click', loadModels);
  $('settings').addEventListener('close', () => $('settings').returnValue === 'ok' && saveSettings());
}

state.config = await api('/api/config');
loadSettings();
wire();
refreshSetup();
