// Teste de fluxo completo com as APIs do Gemini e do Perplexity simuladas localmente.
// Verifica a tela, os pedidos enviados a cada API e o número de páginas do PDF. Não chama serviços reais.
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

// require() encontra também um Playwright instalado globalmente (NODE_PATH); import não.
const { chromium } = createRequire(import.meta.url)('playwright');

const OUT = new URL('./out/', import.meta.url).pathname;
const seen = { classify: [], report: [], review: [] };

const words = (n, seed) => {
  const base = `${seed} Observa-se espessamento retiniano difuso com cistos intrarretinianos na camada nuclear interna e externa, associado a exsudatos duros perifoveais e microaneurismas no polo posterior, sem tração vitreomacular evidente e com preservação parcial da zona elipsoide subfoveal.`.split(' ');
  return Array.from({ length: n }, (_, i) => base[i % base.length]).join(' ');
};

const laudo = () =>
  ['## Dados clínicos', words(60, 'Paciente diabético.'), '## Exames analisados', '### OCT de mácula', `- **OD:** ${words(150, '')}`, `- **OE:** ${words(150, '')}`, '### Retinografia colorida', words(180, ''), '## Síntese e impressão diagnóstica', words(180, ''), '## Considerações terapêuticas', words(110, '')].join('\n\n');

const revisao = () =>
  ['## Benefícios esperados', `${words(170, '')} [3][1]`, '## Riscos e eventos adversos', `${words(160, '')} [2][7]`, '## Aplicação ao caso', `${words(100, '')} [1][9]`].join('\n\n');

const sources = Array.from({ length: 9 }, (_, i) => ({
  title: `Aflibercept, bevacizumab, or ranibizumab for diabetic macular edema: estudo simulado ${i + 1}`,
  url: `https://pubmed.ncbi.nlm.nih.gov/${25000000 + i}/`,
  date: `20${15 + i}-03-01`,
}));

const upstream = http.createServer(async (req, res) => {
  let raw = '';
  for await (const c of req) raw += c;
  const body = raw ? JSON.parse(raw) : {};
  const send = (o) => (res.writeHead(200, { 'content-type': 'application/json' }), res.end(JSON.stringify(o)));
  if (req.url.startsWith('/v1beta/models?')) return send({ models: [{ name: 'models/gemini-flash-latest', displayName: 'Flash', supportedGenerationMethods: ['generateContent'] }] });
  if (req.url.includes(':generateContent')) {
    seen.classify.push({ key: req.headers['x-goog-api-key'], body });
    return send({ candidates: [{ content: { parts: [{ text: JSON.stringify({ tipo_exame: 'OCT de mácula', paciente_nome: 'MARIA TESTE DA SILVA', data_nascimento: '1958-04-12', data_exame: '2026-11-20', olho: 'AO', equipamento: 'Aparelho simulado', achados: 'Espessamento macular com cistos intrarretinianos em AO.', medidas: [{ nome: 'Espessura central OD', valor: '412 µm' }], confianca: 0.9 }) }] } }] });
  }
  if (req.url === '/orchestrator/v1/models') return send({ data: [{ id: 'teste/visao-1' }] });
  if (req.url === '/orchestrator/v1/chat/completions') {
    seen.report.push({ auth: req.headers.authorization, body });
    return send({ model: body.model, choices: [{ message: { content: laudo() } }] });
  }
  if (req.url === '/chat/completions') {
    seen.review.push({ body });
    return send({ model: body.model, choices: [{ message: { content: `<think>rascunho</think>${revisao()}` } }], search_results: sources });
  }
  res.writeHead(404).end('{}');
});

await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${upstream.address().port}`;
const PORT = 3917;
const app = spawn(process.execPath, ['server.js'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: { ...process.env, PORT, GEMINI_BASE_URL: base, PERPLEXITY_BASE_URL: base, GEMINI_API_KEY: 'g-test', PERPLEXITY_API_KEY: 'p-test', ORCHESTRATOR_MODEL: 'teste/visao-1' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
await new Promise((r) => app.stdout.once('data', r));

const browser = await chromium.launch();
try {
  await mkdir(OUT, { recursive: true });
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

  // Imagem de exame fictícia
  await page.setContent('<body style="margin:0;background:#111;color:#eee;font:28px sans-serif"><div style="padding:40px">OCT MACULAR<br>Paciente: MARIA TESTE DA SILVA<br>20/11/2026</div></body>');
  const png = await page.screenshot();

  await page.goto(`http://127.0.0.1:${PORT}/`);
  await page.setInputFiles('#fileInput', [
    { name: 'oct-od.png', mimeType: 'image/png', buffer: png },
    { name: 'retino.png', mimeType: 'image/png', buffer: png },
  ]);
  await page.waitForFunction(() => document.querySelectorAll('.exam textarea').length === 2);
  assert.equal(await page.inputValue('#patientName'), 'MARIA TESTE DA SILVA');
  assert.equal(await page.inputValue('#patientDob'), '1958-04-12');
  await page.fill('#context', 'DM2 há 15 anos, AV 20/60 OD e 20/50 OE.');
  await page.fill('#treatment', 'Anti-VEGF intravítreo em AO.');
  await page.screenshot({ path: `${OUT}workspace.png`, fullPage: true });

  await page.click('#generate');
  await page.waitForSelector('#reportWrap:not([hidden])', { timeout: 20000 });
  await page.waitForTimeout(600);

  // Pedidos enviados
  assert.equal(seen.classify.length, 2);
  assert.equal(seen.classify[0].key, 'g-test');
  assert.equal(seen.classify[0].body.contents[0].parts[0].inlineData.mimeType, 'image/jpeg');
  const rep = seen.report[0];
  assert.equal(rep.auth, 'Bearer p-test');
  assert.equal(rep.body.model, 'teste/visao-1');
  const userContent = rep.body.messages[1].content;
  assert.equal(userContent.filter((c) => c.type === 'image_url').length, 2);
  assert.ok(!JSON.stringify(rep.body.messages).replace(/data:image[^"]+/g, '').includes('MARIA'), 'nome do paciente não deve ir no texto ao Perplexity');
  assert.equal(seen.review[0].body.search_mode, 'academic');
  assert.ok(!JSON.stringify(seen.review[0].body).includes('MARIA'));

  // Documento
  const refs = await page.$$eval('#refs li', (els) => els.map((e) => e.textContent));
  assert.equal(refs.length, 5, 'só as fontes citadas');
  assert.ok(refs[0].includes('simulado 3'), 'renumeradas pela ordem de aparição');
  const review = await page.textContent('#reviewBody');
  assert.ok(!review.includes('rascunho') && review.includes('[1][2]'));
  const count = await page.textContent('#pageCount');
  await page.screenshot({ path: `${OUT}report.png`, fullPage: true });
  const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true });
  await writeFile(`${OUT}laudo.pdf`, pdf);
  const pdfPages = (pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length;
  assert.ok(pdfPages >= 2 && pdfPages <= 5, `PDF com ${pdfPages} páginas`);
  assert.deepEqual(errors, []);
  console.log(`ok · estimativa na tela: ${count} · PDF: ${pdfPages} páginas`);
} finally {
  await browser.close();
  app.kill();
  upstream.close();
}
