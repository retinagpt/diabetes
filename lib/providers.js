import { CLASSIFY_PROMPT, CLASSIFY_SCHEMA, reportMessages, reviewMessages } from './prompts.js';

const GEMINI_BASE = () => process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com';
const PPLX_BASE = () => process.env.PERPLEXITY_BASE_URL || 'https://api.perplexity.ai';
const TIMEOUT_MS = 5 * 60 * 1000;

export class ApiError extends Error {
  constructor(provider, status, detail) {
    super(`${provider} respondeu ${status}: ${detail}`);
    this.provider = provider;
    this.status = status;
  }
}

async function call(provider, url, { method = 'POST', headers = {}, body } = {}) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    throw new ApiError(provider, 0, e.name === 'TimeoutError' ? 'tempo esgotado' : `falha de rede (${e.cause?.code || e.message})`);
  }
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  if (!res.ok) {
    const detail = json?.error?.message || json?.error || json?.detail || text.slice(0, 400);
    throw new ApiError(provider, res.status, typeof detail === 'string' ? detail : JSON.stringify(detail));
  }
  if (!json) throw new ApiError(provider, res.status, 'resposta não é JSON');
  return json;
}

// ---------- Gemini ----------

export async function geminiModels(key) {
  const json = await call('Gemini', `${GEMINI_BASE()}/v1beta/models?pageSize=200`, {
    method: 'GET',
    headers: { 'x-goog-api-key': key },
  });
  return (json.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m) => ({ id: m.name.replace(/^models\//, ''), label: m.displayName || m.name }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

export async function classifyExam({ key, model, file }) {
  const json = await call('Gemini', `${GEMINI_BASE()}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    headers: { 'x-goog-api-key': key },
    body: {
      contents: [
        {
          role: 'user',
          parts: [{ inlineData: { mimeType: file.mime, data: file.data } }, { text: CLASSIFY_PROMPT }],
        },
      ],
      generationConfig: { temperature: 0.1, responseMimeType: 'application/json', responseSchema: CLASSIFY_SCHEMA },
    },
  });
  const cand = json.candidates?.[0];
  const text = (cand?.content?.parts || []).map((p) => p.text || '').join('');
  if (!text) {
    const why = json.promptFeedback?.blockReason || cand?.finishReason || 'resposta vazia';
    throw new ApiError('Gemini', 200, `sem conteúdo (${why})`);
  }
  try {
    return JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch {
    throw new ApiError('Gemini', 200, 'JSON inválido na resposta');
  }
}

// ---------- Perplexity ----------

const pplxHeaders = (key) => ({ authorization: `Bearer ${key}` });

export async function orchestratorModels(key) {
  const json = await call('Perplexity Orchestrator', `${PPLX_BASE()}/orchestrator/v1/models`, {
    method: 'GET',
    headers: pplxHeaders(key),
  });
  const list = Array.isArray(json) ? json : json.data || json.models || [];
  return list
    .map((m) => ({ id: m.id || m.name, label: m.display_name || m.name || m.id }))
    .filter((m) => m.id)
    .sort((a, b) => a.id.localeCompare(b.id));
}

function messageText(json) {
  const content = json.choices?.[0]?.message?.content;
  const text = Array.isArray(content) ? content.map((c) => c.text || '').join('') : content || '';
  // Modelos de raciocínio podem devolver o rascunho entre <think>; ele não faz parte do laudo.
  return text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
}

export async function writeReport({ key, model, input, images }) {
  const send = async (imgs) => {
    const { system, user, budget } = reportMessages({ ...input, withImages: imgs.length > 0 });
    const json = await call('Perplexity Orchestrator', `${PPLX_BASE()}/orchestrator/v1/chat/completions`, {
      headers: pplxHeaders(key),
      body: {
        model,
        temperature: 0.2,
        max_tokens: Math.round(budget.laudo * 4) + 1500,
        messages: [
          { role: 'system', content: system },
          {
            role: 'user',
            content: imgs.length
              ? [
                  { type: 'text', text: user },
                  ...imgs.map((im) => ({ type: 'image_url', image_url: { url: `data:${im.mime};base64,${im.data}` } })),
                ]
              : user,
          },
        ],
      },
    });
    const markdown = messageText(json);
    if (!markdown) throw new ApiError('Perplexity Orchestrator', 200, 'resposta sem texto');
    return { markdown, usage: json.usage || null, model: json.model || model };
  };

  if (!images?.length) return { ...(await send([])), usedImages: 0 };
  try {
    return { ...(await send(images)), usedImages: images.length };
  } catch (e) {
    // Modelo sem visão (ou limite de tamanho): refaz só com a leitura do Gemini e avisa.
    if (!(e instanceof ApiError) || ![400, 404, 413, 415, 422].includes(e.status)) throw e;
    const out = await send([]);
    return { ...out, usedImages: 0, warning: `O modelo ${model} recusou as imagens (${e.message}). O laudo foi redigido apenas a partir da leitura do Gemini.` };
  }
}

export async function writeReview({ key, model, input }) {
  const { system, user, budget } = reviewMessages(input);
  const body = {
    model,
    temperature: 0.2,
    search_mode: 'academic',
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
  };
  let json;
  try {
    json = await call('Perplexity Sonar', `${PPLX_BASE()}/chat/completions`, { headers: pplxHeaders(key), body });
  } catch (e) {
    if (!(e instanceof ApiError) || ![400, 422].includes(e.status)) throw e;
    delete body.search_mode;
    json = await call('Perplexity Sonar', `${PPLX_BASE()}/chat/completions`, { headers: pplxHeaders(key), body });
  }
  const raw = messageText(json);
  if (!raw) throw new ApiError('Perplexity Sonar', 200, 'resposta sem texto');

  const sources = (json.search_results?.length ? json.search_results : (json.citations || []).map((c) => (typeof c === 'string' ? { url: c } : c))).map(
    (s) => ({ title: s.title || '', url: s.url || '', date: s.date || s.last_updated || '' }),
  );
  return { ...renumber(raw, sources), usage: json.usage || null, model: json.model || model, budget };
}

// Mantém só as fontes realmente citadas e renumera pela ordem de aparição no texto.
export function renumber(markdown, sources) {
  const map = new Map();
  const references = [];
  const text = markdown.replace(/\[(\d+)\]/g, (m, n) => {
    const src = sources[Number(n) - 1];
    if (!src) return '';
    if (!map.has(n)) {
      map.set(n, references.length + 1);
      references.push(src);
    }
    return `[${map.get(n)}]`;
  });
  return { markdown: text, references };
}
