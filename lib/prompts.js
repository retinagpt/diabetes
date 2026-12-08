// Orçamento de palavras por extensão total do documento (páginas A4).
const BUDGETS = {
  2: { laudo: 480, revisao: 220, refs: 6 },
  2.5: { laudo: 620, revisao: 280, refs: 8 },
  3: { laudo: 760, revisao: 380, refs: 8 },
  3.5: { laudo: 850, revisao: 450, refs: 10 },
  4: { laudo: 1000, revisao: 520, refs: 12 },
  4.5: { laudo: 1150, revisao: 600, refs: 12 },
  5: { laudo: 1300, revisao: 680, refs: 14 },
};

export function budgetFor(pages) {
  const p = Math.min(5, Math.max(2, Math.round(Number(pages || 3.5) * 2) / 2));
  return { pages: p, ...BUDGETS[p] };
}

export const EXAM_TYPES = [
  'Retinografia colorida',
  'Retinografia de campo amplo',
  'Autofluorescência',
  'Angiofluoresceinografia',
  'Angiografia com indocianina verde',
  'OCT de mácula',
  'OCT de nervo óptico',
  'OCT-Angiografia',
  'Campo visual',
  'Ultrassonografia ocular',
  'Topografia / tomografia de córnea',
  'Biometria',
  'Microscopia especular',
  'Eletrofisiologia',
  'Exame laboratorial',
  'Laudo ou documento',
  'Outro',
];

export const CLASSIFY_PROMPT = `Você é um assistente de leitura de exames médicos, com ênfase em oftalmologia.
Analise o arquivo anexo (imagem ou PDF de um exame) e devolva um JSON conforme o esquema.

Regras:
- tipo_exame: escolha a categoria que melhor descreve o exame.
- paciente_nome, paciente_id, data_nascimento e data_exame: transcreva SOMENTE o que estiver legível no arquivo. Se não estiver visível, devolva string vazia. Nunca deduza.
- Datas no formato AAAA-MM-DD. Atenção ao padrão do aparelho (DD/MM/AAAA no Brasil; alguns equipamentos usam MM/DD/AAAA) e não confunda data de nascimento com data do exame.
- olho: OD, OE, AO (ambos no mesmo arquivo) ou "indeterminado".
- achados: descrição objetiva e detalhada, em linguagem médica, do que se observa, separando OD e OE quando houver ambos. Descreva apenas o que é visível; não sugira diagnóstico nem conduta.
- medidas: valores numéricos impressos no exame (por exemplo espessura macular central, RNFL média, MD, PSD, acuidade), com unidade e olho.
- qualidade: comente a qualidade técnica se ela limitar a interpretação; caso contrário "adequada".
- confianca: de 0 a 1, sua confiança na classificação e na leitura dos dados de identificação.`;

export const CLASSIFY_SCHEMA = {
  type: 'OBJECT',
  properties: {
    tipo_exame: { type: 'STRING', enum: EXAM_TYPES },
    detalhe: { type: 'STRING', description: 'Protocolo ou subtipo, se houver' },
    paciente_nome: { type: 'STRING' },
    paciente_id: { type: 'STRING' },
    data_nascimento: { type: 'STRING' },
    data_exame: { type: 'STRING' },
    olho: { type: 'STRING', enum: ['OD', 'OE', 'AO', 'indeterminado'] },
    equipamento: { type: 'STRING' },
    qualidade: { type: 'STRING' },
    achados: { type: 'STRING' },
    medidas: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: { nome: { type: 'STRING' }, valor: { type: 'STRING' } },
        required: ['nome', 'valor'],
      },
    },
    confianca: { type: 'NUMBER' },
  },
  required: ['tipo_exame', 'paciente_nome', 'data_exame', 'olho', 'achados', 'confianca'],
};

function examBlock(e, i) {
  const medidas = (e.medidas || []).map((m) => `${m.nome}: ${m.valor}`).join('; ');
  return [
    `### Exame ${i + 1}: ${e.tipo_exame}${e.detalhe ? ` (${e.detalhe})` : ''}`,
    `Data: ${e.data_exame || 'não identificada'} | Olho: ${e.olho || 'indeterminado'}${e.equipamento ? ` | Equipamento: ${e.equipamento}` : ''}`,
    e.qualidade && e.qualidade !== 'adequada' ? `Qualidade: ${e.qualidade}` : '',
    `Leitura preliminar: ${e.achados || '(sem descrição)'}`,
    medidas ? `Medidas: ${medidas}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

export function reportMessages({ exams, context, treatment, age, pages, withImages }) {
  const b = budgetFor(pages);
  const system = `Você é um médico oftalmologista especialista em retina redigindo um laudo integrado de exames complementares, em português do Brasil, para outro médico.

Estilo:
- Linguagem médica técnica, objetiva e sintética. Sem rodeios, sem repetir o enunciado, sem frases de abertura ou encerramento, sem avisos genéricos.
- Extensão máxima: ${b.laudo} palavras. Priorize o que muda conduta.
- Markdown simples: títulos com "## ", listas com "- ", negrito com moderação. Não use tabelas com mais de 4 colunas.

Estrutura obrigatória (use exatamente estes títulos, omitindo um título apenas se não houver conteúdo):
## Dados clínicos
## Exames analisados
(um subtítulo "### " por modalidade, em ordem cronológica; descreva OD e OE separadamente; cite medidas relevantes; quando houver exames seriados da mesma modalidade, descreva a evolução)
## Síntese e impressão diagnóstica
(correlação entre as modalidades, hipótese diagnóstica principal com estadiamento quando aplicável, e diferenciais pertinentes)
## Considerações terapêuticas
(conduta e seguimento sugeridos, de forma concisa, para decisão do médico assistente)

Rigor:
- Baseie-se apenas no que está nos exames e nos dados fornecidos. Não invente achados, medidas ou datas.
- ${withImages ? 'As imagens dos exames estão anexas: confira a leitura preliminar contra as imagens e corrija-a quando divergir.' : 'As imagens não foram anexadas: trabalhe a partir da leitura preliminar e indique quando ela for insuficiente.'}
- Sinalize, em uma frase, limitações de qualidade ou dados ausentes que restrinjam a conclusão.
- Não escreva nome, documento ou outros identificadores do paciente; o cabeçalho é preenchido à parte.`;

  const user = [
    '# Dados fornecidos pelo médico',
    age ? `Idade: ${age}` : '',
    `Contexto clínico: ${context?.trim() || 'não informado'}`,
    `Tratamento em curso ou proposto: ${treatment?.trim() || 'não informado'}`,
    '',
    '# Exames (leitura preliminar automatizada)',
    ...exams.map(examBlock),
    '',
    'Redija o laudo integrado.',
  ]
    .filter((l) => l !== '')
    .join('\n\n');

  return { system, user, budget: b };
}

export function reviewMessages({ report, treatment, age, pages }) {
  const b = budgetFor(pages);
  const system = `Você é um médico oftalmologista redigindo a seção "Revisão da literatura" que acompanha um laudo, em português do Brasil, para outro médico.

Objetivo: discutir, com base em evidência publicada, o tratamento deste caso, especificamente RISCOS e BENEFÍCIOS das opções terapêuticas pertinentes ao diagnóstico e ao estágio descritos.

Regras:
- Pesquise literatura médica revisada por pares: ensaios clínicos randomizados, metanálises, revisões sistemáticas e diretrizes de sociedades. Prefira publicações dos últimos 10 anos, mantendo os ensaios pivotais clássicos.
- Extensão máxima: ${b.revisao} palavras. Texto corrido e denso, sem introdução genérica e sem conclusão repetitiva.
- Markdown simples com exatamente estes títulos: "## Benefícios esperados", "## Riscos e eventos adversos", "## Aplicação ao caso".
- Cite números quando existirem (ganho de acuidade em letras, redução de risco, incidência de eventos adversos), sempre com a fonte.
- Toda afirmação factual leva citação numérica entre colchetes, como [1] ou [2][3], correspondendo às fontes da busca. Use no máximo ${b.refs} fontes distintas.
- Não cite nada que não tenha sido encontrado na busca. Se a evidência for limitada ou conflitante, diga isso.
- Não escreva a lista de referências: ela é montada automaticamente a partir das fontes.`;

  const user = [
    age ? `Idade do paciente: ${age}` : '',
    `Tratamento em curso ou proposto pelo médico: ${treatment?.trim() || 'não informado; considere as opções padrão para o diagnóstico abaixo'}`,
    '',
    'Laudo integrado do caso:',
    report,
  ]
    .filter(Boolean)
    .join('\n\n');

  return { system, user, budget: b };
}
