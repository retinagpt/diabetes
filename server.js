import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiError, classifyExam, geminiModels, orchestratorModels, writeReport, writeReview } from './lib/providers.js';
import { EXAM_TYPES } from './lib/prompts.js';

try {
  process.loadEnvFile();
} catch {
  // sem .env: as chaves vêm do ambiente ou da tela de Configurações
}

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const MAX_BODY = 120 * 1024 * 1024;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const env = (k) => (process.env[k] || '').trim();

function keys(req) {
  return {
    gemini: (req.headers['x-gemini-key'] || '').trim() || env('GEMINI_API_KEY'),
    perplexity: (req.headers['x-perplexity-key'] || '').trim() || env('PERPLEXITY_API_KEY'),
  };
}

function need(value, message) {
  if (!value) throw new HttpError(400, message);
  return value;
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw new HttpError(413, 'Envio grande demais. Reduza o número ou o tamanho dos arquivos.');
    chunks.push(c);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new HttpError(400, 'JSON inválido');
  }
}

const routes = {
  'GET /api/config': async () => ({
    hasGeminiKey: !!env('GEMINI_API_KEY'),
    hasPerplexityKey: !!env('PERPLEXITY_API_KEY'),
    defaults: {
      geminiModel: env('GEMINI_MODEL') || 'gemini-flash-latest',
      orchestratorModel: env('ORCHESTRATOR_MODEL'),
      reviewModel: env('REVIEW_MODEL') || 'sonar-pro',
    },
    examTypes: EXAM_TYPES,
  }),

  'GET /api/models/gemini': async (req) => ({
    models: await geminiModels(need(keys(req).gemini, 'Informe a chave da API do Gemini em Configurações.')),
  }),

  'GET /api/models/orchestrator': async (req) => ({
    models: await orchestratorModels(need(keys(req).perplexity, 'Informe a chave da API do Perplexity em Configurações.')),
  }),

  'POST /api/classify': async (req) => {
    const key = need(keys(req).gemini, 'Informe a chave da API do Gemini em Configurações.');
    const { file, model } = await readJson(req);
    need(file?.data && file?.mime, 'Arquivo ausente.');
    return { exam: await classifyExam({ key, model: need(model, 'Escolha o modelo do Gemini.'), file }) };
  },

  'POST /api/report': async (req) => {
    const key = need(keys(req).perplexity, 'Informe a chave da API do Perplexity em Configurações.');
    const { model, images, ...input } = await readJson(req);
    need(input.exams?.length, 'Nenhum exame para laudar.');
    return writeReport({ key, model: need(model, 'Escolha o modelo do Orchestrator em Configurações.'), input, images });
  },

  'POST /api/review': async (req) => {
    const key = need(keys(req).perplexity, 'Informe a chave da API do Perplexity em Configurações.');
    const { model, ...input } = await readJson(req);
    need(input.report, 'Laudo ausente.');
    return writeReview({ key, model: need(model, 'Escolha o modelo da revisão.'), input });
  },
};

async function serveStatic(urlPath, res) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.slice(1);
  const file = path.join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC + path.sep)) throw new HttpError(404, 'Não encontrado');
  let data;
  try {
    data = await readFile(file);
  } catch {
    throw new HttpError(404, 'Não encontrado');
  }
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
  res.end(data);
}

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  try {
    const handler = routes[`${req.method} ${pathname}`];
    if (handler) {
      const out = await handler(req);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(out));
    } else if (req.method === 'GET' && !pathname.startsWith('/api/')) {
      await serveStatic(decodeURIComponent(pathname), res);
    } else {
      throw new HttpError(404, 'Não encontrado');
    }
  } catch (e) {
    const status = e instanceof HttpError ? e.status : e instanceof ApiError ? 502 : 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: e.message || 'Erro interno' }));
  }
});

// Só aceita conexões da própria máquina: o app lida com dados de pacientes e chaves de API.
const port = Number(env('PORT')) || 3000;
const host = env('HOST') || '127.0.0.1';
server.listen(port, host, () => console.log(`Laudos: http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`));
