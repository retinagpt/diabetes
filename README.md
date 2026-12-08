# Laudo integrado de exames

Aplicativo local que recebe as imagens e PDFs dos exames de um paciente e devolve um documento de 2 a 5 páginas A4:
laudo integrado, revisão da literatura sobre riscos e benefícios do tratamento e referências.

## Como funciona

1. **Leitura (Gemini).** Cada arquivo arrastado é classificado (tipo de exame, olho, equipamento), tem nome do paciente e data extraídos e recebe uma leitura preliminar. Tudo fica editável na tela.
2. **Laudo (Perplexity Orchestrator).** As leituras, o contexto clínico e as imagens vão para o modelo escolhido em `POST /orchestrator/v1/chat/completions`. O nome do paciente não é enviado no texto; o cabeçalho é montado localmente.
3. **Revisão da literatura (Perplexity Sonar, modo acadêmico).** O Orchestrator não faz busca na web, então a revisão usa o Sonar com a mesma chave. A lista de referências é montada só com as fontes que a busca devolveu e que o texto cita.
4. **Documento.** O texto é editável na página. "Imprimir / salvar PDF" gera o A4 com numeração de páginas; o contador mostra a extensão estimada e avisa acima de 5.

## Rodar

Requer Node 20.12 ou mais novo. Não há dependências para instalar.

```bash
cp .env.example .env   # opcional: as chaves também podem ser postas na tela de Configurações
npm start              # abre em http://127.0.0.1:3000
```

Em **Configurações**: informe as chaves do Gemini e do Perplexity, clique em "Carregar listas de modelos" e escolha o modelo do Orchestrator (ID `provedor/modelo`, com suporte a imagem). Se o modelo recusar imagens, o laudo é redigido só com a leitura do Gemini e a tela avisa.

## Limites

- PDFs são lidos pelo Gemini, mas não seguem como imagem para o Perplexity (só a leitura).
- No máximo 16 imagens são anexadas ao Perplexity por laudo; cada imagem é reduzida a 2000 px no lado maior.
- TIFF e DICOM não são aceitos: exporte como JPG, PNG ou PDF.
- O servidor só escuta em `127.0.0.1`. As imagens dos exames trazem dados do paciente e são enviadas ao Google e ao Perplexity: confira se isso é compatível com o consentimento e a política de dados da clínica.
- O laudo é um rascunho para revisão e assinatura do médico.

## Teste

`npm test` roda o fluxo completo no navegador contra APIs simuladas (precisa do Playwright) e confere os pedidos enviados e o número de páginas do PDF. Não substitui um teste com as chaves reais.
