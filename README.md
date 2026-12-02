# claudia-bek

API do controle financeiro da família da Cláudia (Node.js + Express + Supabase).

## Configuração

Copie `.env.example` para `.env` e preencha as variáveis. No Railway, cadastre
as mesmas em **Variables**. Nenhuma chave fica escrita no código.

| Variável | Obrigatória | O que é |
|---|---|---|
| `SUPABASE_URL` | sim | Project URL do Supabase |
| `SUPABASE_KEY` | sim | Chave **secreta** (`sb_secret_...` ou `service_role`). Com a chave pública a API não sobe: com RLS ligado, ela devolveria listas vazias com 200 (falso sucesso). |
| `API_TOKEN` | recomendada | Token exigido em `Authorization: Bearer <token>` nas rotas `/lancamentos` e `/transacoes`. Sem ele, essas rotas ficam abertas e a API avisa no log. |
| `TALLY_SECRET` | para o webhook | Valor esperado no cabeçalho `x-tally-secret` do `POST /webhooks/tally`. Sem ele, o webhook recusa tudo com 401. |
| `TALLY_CATEGORIA_ID` | não | Categoria dos lançamentos vindos do Tally (padrão `1`). |
| `PORT` | não | Porta do servidor (padrão 3000; o Railway define sozinho). |

Gere um token com:

```
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

```
npm install
npm start
```

## Endpoints

### Respostas de erro (todas as rotas)

Todo erro responde JSON no formato `{ "erro": "<codigo>" }`, sem mensagem do
banco, stack trace ou caminho de arquivo. O detalhe fica só no log do servidor.

| Situação | Status | `erro` |
|---|---|---|
| Sem token ou token errado (quando `API_TOKEN` está definido) | 401 | `nao_autorizado` |
| Corpo que não é JSON válido | 400 | `json_invalido` |
| Rota inexistente | 404 | `rota_nao_encontrada` |
| Falha inesperada | 500 | `erro_interno` |

### `GET /health`

Responde `200` com o nome e a versão do serviço. Não exige token. Serve para
conferir qual versão está no ar no Railway.

### `POST /lancamentos`

Grava um lançamento na tabela `lancamentos` e responde `201 { "lancamento_id": N }`.

| Situação | Status | `erro` |
|---|---|---|
| Valor ausente, não numérico ou ≤ 0 | 400 | `valor_invalido` |
| Tipo diferente de `entrada`/`saida` | 400 | `tipo_invalido` |
| `usuario_id`, `conta_id` ou `categoria_id` inexistente | 400 | `referencia_invalida` |
| Campo obrigatório faltando | 400 | `campo_obrigatorio` |
| Texto onde se espera número | 400 | `formato_invalido` |
| Data inexistente ou mal formatada (ex. `2025-02-30`) | 400 | `data_invalida` |
| Dado recusado por regra do banco | 400 | `dado_fora_da_regra` |
| Qualquer outro erro do Supabase | 500 | `erro_ao_gravar_lancamento` |

### `POST /webhooks/tally`

Recebe as respostas do formulário do Tally e grava um lançamento de **saída**.
Antes de usar, rode `supabase/002_submissao_tally.sql` no SQL Editor (cria a
coluna `submissao_tally` com restrição única).

Corpo esperado:

```json
{"data":{"submissionId":"sub_7f3a9c12","fields":{"email":"claudia@exemplo.com.br",
"valor":"1.250,80","data":"05/05/2025","descricao":"mercado do mes"}}}
```

- O cabeçalho `x-tally-secret` é conferido **antes** de ler o corpo. Diferente
  de `TALLY_SECRET` → `401 nao_autorizado`, sem tocar no banco. Esta rota não
  usa o `API_TOKEN`.
- `valor` em formato brasileiro (`1.250,80` → `1250.80`) e `data` em
  `DD/MM/AAAA` (`05/05/2025` → `2025-05-05`).
- O usuário é encontrado pelo `email`, convertido para minúsculas (guarde os
  e-mails em minúsculas na tabela `usuarios`), e a conta é
  a primeira conta dele. A categoria vem de `TALLY_CATEGORIA_ID`.
- Grava com `upsert` + `onConflict: "submissao_tally"` + `ignoreDuplicates`
  (`ON CONFLICT DO NOTHING`). O banco garante que o mesmo `submissionId` nunca
  vira dois lançamentos, mesmo com dois envios ao mesmo tempo.

| Situação | Status | Corpo |
|---|---|---|
| Gravou agora | 201 | `{ "duplicado": false }` |
| `submissionId` já recebido antes | 201 | `{ "duplicado": true }` |
| Segredo ausente ou errado | 401 | `{ "erro": "nao_autorizado" }` |
| `submissionId` ausente | 400 | `{ "erro": "submission_id_invalido" }` |
| Valor fora do formato ou ≤ 0 | 400 | `{ "erro": "valor_invalido" }` |
| Data fora de `DD/MM/AAAA` ou inexistente | 400 | `{ "erro": "data_invalida" }` |
| E-mail ausente | 400 | `{ "erro": "email_invalido" }` |
| E-mail sem usuário cadastrado | 422 | `{ "erro": "usuario_nao_encontrado" }` |
| Usuário sem conta | 422 | `{ "erro": "usuario_sem_conta" }` |
| Erro do Supabase | 500 | `{ "erro": "erro_ao_gravar_lancamento" }` |

### `GET /transacoes?mes=AAAA-MM`

Para a Cláudia conferir o mês pelo celular.

**Entrada**

| Parâmetro | Onde | Formato | Exemplo |
|---|---|---|---|
| `mes` | query string (obrigatório) | `AAAA-MM`, mês de `01` a `12` | `2025-05` |

**Regra do mês inválido**

Responde `400` quando `mes` está ausente, vazio, repetido na URL, fora do
formato `AAAA-MM` (por exemplo `2025-5`, `2025-13`, `maio`, `05-2025`) ou com
ano fora de 2000 a 2100 (por exemplo `0000-01`). O mês inválido nunca chega ao banco.

```json
{ "erro": "mes_invalido", "formato_esperado": "AAAA-MM, de 2000-01 a 2100-12, por exemplo 2025-05" }
```

**Processamento**

- Busca os lançamentos do **usuário 1** com `data_lancamento` de `AAAA-MM-01`
  (inclusive) até o dia 1 do mês seguinte (exclusive).
- Ordena por `data_lancamento` e depois por `lancamento_id`.
- Busca em páginas de 1000 linhas (o limite do Supabase por consulta), para
  os totais não ficarem incompletos em meses com muitos lançamentos.
- Soma os valores por tipo em centavos, para não acumular erro de arredondamento.

**Saída `200`**

```json
{
  "mes": "2025-05",
  "usuario_id": 1,
  "quantidade": 1,
  "lancamentos": [
    {
      "lancamento_id": 1,
      "usuario_id": 1,
      "conta_id": 1,
      "categoria_id": 1,
      "tipo": "saida",
      "valor": 1250.8,
      "data_lancamento": "2025-05-05",
      "descricao": "mercado do mes"
    }
  ],
  "totais": { "entrada": 0, "saida": 1250.8, "saldo": -1250.8 }
}
```

- `totais.entrada`: soma dos lançamentos com `tipo = "entrada"`.
- `totais.saida`: soma dos lançamentos com `tipo = "saida"`.
- `totais.saldo`: `entrada - saida`.
- Mês sem lançamentos: `200` com `lancamentos: []` e todos os totais `0`.

**Erro do Supabase** → `500 { "erro": "erro_ao_consultar_lancamentos" }`, sem fingir sucesso.

**Conferência no Supabase** (SQL Editor), deve bater com `totais`:

```sql
select tipo, sum(valor) as total, count(*) as quantidade
from lancamentos
where usuario_id = 1
  and data_lancamento >= '2025-05-01'
  and data_lancamento <  '2025-06-01'
group by tipo;
```
