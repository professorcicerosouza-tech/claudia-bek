const crypto = require("crypto");
const express = require("express");
const { createClient } = require("@supabase/supabase-js");

// Le o .env local com o recurso nativo do Node (20.12+), sem dotenv.
// No Railway nao existe .env: as variaveis vem de Variables.
try {
  process.loadEnvFile();
} catch {
  // sem arquivo .env: segue com as variaveis do ambiente
}

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;
const API_TOKEN = process.env.API_TOKEN;
const TALLY_SECRET = process.env.TALLY_SECRET;
const TALLY_CATEGORIA_ID = Number(process.env.TALLY_CATEGORIA_ID || 1);

if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error(
    "Defina SUPABASE_URL e SUPABASE_KEY no ambiente (veja .env.example)."
  );
  process.exit(1);
}

// Com RLS ligado e sem politicas, a chave publica nao da erro: devolve listas
// vazias. A API responderia 200 com totais 0 (falso sucesso). Melhor nao subir.
function chaveEhPublica(chave) {
  if (chave.startsWith("sb_publishable_")) return true;
  if (chave.startsWith("eyJ")) {
    try {
      const payload = JSON.parse(
        Buffer.from(chave.split(".")[1], "base64url").toString("utf8")
      );
      return payload.role === "anon";
    } catch {
      return false;
    }
  }
  return false;
}

if (chaveEhPublica(SUPABASE_KEY)) {
  console.error(
    "SUPABASE_KEY e uma chave publica (publishable/anon). Use a chave secreta " +
      "(sb_secret_... ou service_role): com RLS ligado, a publica devolve listas vazias."
  );
  process.exit(1);
}

if (!API_TOKEN) {
  console.warn(
    "AVISO: API_TOKEN nao definido. /lancamentos e /transacoes estao abertos para qualquer um."
  );
}

if (!TALLY_SECRET) {
  console.warn(
    "AVISO: TALLY_SECRET nao definido. POST /webhooks/tally vai recusar tudo com 401."
  );
}

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { persistSession: false },
});

const app = express();
app.disable("x-powered-by");

// O segredo do Tally e conferido ANTES de ler o corpo: requisicao sem o
// segredo certo recebe 401 sem que nada dela seja processado.
app.use("/webhooks/tally", (req, res, next) => {
  if (!segredoConfere(req.get("x-tally-secret"), TALLY_SECRET)) {
    return res.status(401).json({ erro: "nao_autorizado" });
  }
  return next();
});

app.use(express.json());

app.get("/health", (req, res) => {
  res.status(200).json({
    servico: "financas-claudia",
    versao: "1.4.0",
  });
});

// Compara segredos em tempo constante (nao revela quantos caracteres batem).
function segredoConfere(recebido, esperado) {
  if (typeof recebido !== "string" || !esperado) return false;
  const a = Buffer.from(recebido);
  const b = Buffer.from(esperado);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Exige "Authorization: Bearer <API_TOKEN>" quando API_TOKEN estiver definido.
function exigirToken(req, res, next) {
  if (!API_TOKEN) return next();

  const cabecalho = req.get("authorization") || "";
  const recebido = cabecalho.startsWith("Bearer ") ? cabecalho.slice(7) : "";

  if (!segredoConfere(recebido, API_TOKEN)) {
    return res.status(401).json({ erro: "nao_autorizado" });
  }
  return next();
}

// Erros do Postgres causados pelos dados enviados viram 400 com mensagem propria.
// Qualquer outro erro do banco vira 500 generico. O detalhe fica so no log.
const ERROS_DO_CLIENTE = {
  23503: "referencia_invalida", // usuario_id, conta_id ou categoria_id inexistente
  23502: "campo_obrigatorio", // coluna NOT NULL sem valor
  23514: "dado_fora_da_regra", // CHECK (tipo, valor)
  "22P02": "formato_invalido", // texto onde se espera numero
  22007: "data_invalida", // formato de data invalido
  22008: "data_invalida", // data inexistente, ex. 2025-02-30
};

function responderErroDoBanco(res, error, mensagemPadrao) {
  const erroDoCliente = ERROS_DO_CLIENTE[error && error.code];
  if (erroDoCliente) {
    return res.status(400).json({ erro: erroDoCliente });
  }
  return res.status(500).json({ erro: mensagemPadrao });
}

app.post("/lancamentos", exigirToken, async (req, res) => {
  const body = req.body || {};

  const valorRecebido = body.valor;
  const valor =
    typeof valorRecebido === "string" || typeof valorRecebido === "number"
      ? Number(valorRecebido)
      : NaN;

  if (
    valorRecebido === undefined ||
    (typeof valorRecebido === "string" && valorRecebido.trim() === "") ||
    !Number.isFinite(valor) ||
    valor <= 0
  ) {
    return res.status(400).json({ erro: "valor_invalido" });
  }

  if (body.tipo !== "entrada" && body.tipo !== "saida") {
    return res.status(400).json({ erro: "tipo_invalido" });
  }

  const novoLancamento = {
    usuario_id: body.usuario_id,
    conta_id: body.conta_id,
    categoria_id: body.categoria_id,
    tipo: body.tipo,
    valor,
    data_lancamento: body.data_lancamento,
    descricao: body.descricao,
  };

  try {
    const { data, error } = await supabase
      .from("lancamentos")
      .insert(novoLancamento)
      .select("lancamento_id")
      .single();

    if (error) {
      console.error("Erro do Supabase ao inserir lancamento:", error);
      return responderErroDoBanco(res, error, "erro_ao_gravar_lancamento");
    }

    return res.status(201).json({ lancamento_id: data.lancamento_id });
  } catch (err) {
    console.error("Falha ao falar com o Supabase:", err);
    return res.status(500).json({ erro: "erro_ao_gravar_lancamento" });
  }
});

// Usuario fixo enquanto a API nao tem login (a Claudia e o usuario 1).
const USUARIO_PADRAO = 1;
const FORMATO_MES = /^(\d{4})-(0[1-9]|1[0-2])$/;
const ANO_MINIMO = 2000;
const ANO_MAXIMO = 2100;
// O Supabase devolve no maximo 1000 linhas por consulta: busca em paginas.
const TAMANHO_PAGINA = 1000;

// Soma em centavos para nao acumular erro de ponto flutuante.
function somarCentavos(lista) {
  return lista.reduce(
    (total, item) => total + Math.round(Number(item.valor) * 100),
    0
  );
}

async function buscarLancamentosDoPeriodo(inicio, fim) {
  const todos = [];
  for (let de = 0; ; de += TAMANHO_PAGINA) {
    const { data, error } = await supabase
      .from("lancamentos")
      .select(
        "lancamento_id, usuario_id, conta_id, categoria_id, tipo, valor, data_lancamento, descricao"
      )
      .eq("usuario_id", USUARIO_PADRAO)
      .gte("data_lancamento", inicio)
      .lt("data_lancamento", fim)
      .order("data_lancamento", { ascending: true })
      .order("lancamento_id", { ascending: true })
      .range(de, de + TAMANHO_PAGINA - 1);

    if (error) return { error };
    todos.push(...data);
    if (data.length < TAMANHO_PAGINA) return { data: todos };
  }
}

app.get("/transacoes", exigirToken, async (req, res) => {
  const mes = req.query.mes;
  const partes = typeof mes === "string" ? FORMATO_MES.exec(mes) : null;
  const ano = partes ? Number(partes[1]) : NaN;

  if (!partes || ano < ANO_MINIMO || ano > ANO_MAXIMO) {
    return res.status(400).json({
      erro: "mes_invalido",
      formato_esperado: `AAAA-MM, de ${ANO_MINIMO}-01 a ${ANO_MAXIMO}-12, por exemplo 2025-05`,
    });
  }

  const numeroMes = Number(partes[2]);
  const inicio = `${mes}-01`;
  const proximoAno = numeroMes === 12 ? ano + 1 : ano;
  const proximoMes = numeroMes === 12 ? 1 : numeroMes + 1;
  const fim = `${proximoAno}-${String(proximoMes).padStart(2, "0")}-01`;

  try {
    const { data, error } = await buscarLancamentosDoPeriodo(inicio, fim);

    if (error) {
      console.error("Erro do Supabase ao listar lancamentos:", error);
      return res.status(500).json({ erro: "erro_ao_consultar_lancamentos" });
    }

    const entrada = somarCentavos(data.filter((l) => l.tipo === "entrada"));
    const saida = somarCentavos(data.filter((l) => l.tipo === "saida"));

    return res.status(200).json({
      mes,
      usuario_id: USUARIO_PADRAO,
      quantidade: data.length,
      lancamentos: data,
      totais: {
        entrada: entrada / 100,
        saida: saida / 100,
        saldo: (entrada - saida) / 100,
      },
    });
  } catch (err) {
    console.error("Falha ao falar com o Supabase:", err);
    return res.status(500).json({ erro: "erro_ao_consultar_lancamentos" });
  }
});

// ---------------------------------------------------------------------------
// Webhook do Tally
// ---------------------------------------------------------------------------

// "1.250,80" -> 1250.8 | "80" -> 80 | "1250,8" -> 1250.8. Formato invalido -> NaN.
const FORMATO_VALOR_BR = /^(\d{1,3}(\.\d{3})*|\d+)(,\d{1,2})?$/;

function converterValorBR(texto) {
  if (typeof texto !== "string") return NaN;
  const limpo = texto.trim();
  if (!FORMATO_VALOR_BR.test(limpo)) return NaN;
  return Number(limpo.replace(/\./g, "").replace(",", "."));
}

// "05/05/2025" -> "2025-05-05". Data inexistente (31/02/2025) -> null.
const FORMATO_DATA_BR = /^(\d{2})\/(\d{2})\/(\d{4})$/;

function converterDataBR(texto) {
  const partes =
    typeof texto === "string" ? FORMATO_DATA_BR.exec(texto.trim()) : null;
  if (!partes) return null;

  const [, dia, mes, ano] = partes;
  const data = new Date(Date.UTC(Number(ano), Number(mes) - 1, Number(dia)));
  const confere =
    data.getUTCFullYear() === Number(ano) &&
    data.getUTCMonth() === Number(mes) - 1 &&
    data.getUTCDate() === Number(dia);

  return confere ? `${ano}-${mes}-${dia}` : null;
}

app.post("/webhooks/tally", async (req, res) => {
  // 1) O segredo ja foi conferido no middleware de /webhooks/tally, antes do
  //    express.json(). Daqui para baixo a requisicao e do Tally.
  const dados = (req.body && req.body.data) || {};
  const campos = dados.fields || {};
  const submissionId = dados.submissionId;

  if (
    typeof submissionId !== "string" ||
    submissionId.trim() === "" ||
    submissionId.length > 100
  ) {
    return res.status(400).json({ erro: "submission_id_invalido" });
  }

  // 2) Conversao dos formatos brasileiros.
  const valor = converterValorBR(campos.valor);
  if (!Number.isFinite(valor) || valor <= 0) {
    return res.status(400).json({ erro: "valor_invalido" });
  }

  const dataLancamento = converterDataBR(campos.data);
  if (!dataLancamento) {
    return res.status(400).json({ erro: "data_invalida" });
  }

  const email =
    typeof campos.email === "string" ? campos.email.trim().toLowerCase() : "";
  if (!email) {
    return res.status(400).json({ erro: "email_invalido" });
  }

  try {
    // Descobre de quem e o lancamento (e a conta dessa pessoa) pelo e-mail.
    // Isto nao e checagem de duplicidade: quem impede duplicado e o upsert abaixo.
    const { data: usuario, error: erroUsuario } = await supabase
      .from("usuarios")
      .select("usuario_id, contas (conta_id)")
      .eq("email", email)
      .order("conta_id", { referencedTable: "contas", ascending: true })
      .limit(1, { referencedTable: "contas" })
      .maybeSingle();

    if (erroUsuario) {
      console.error("Erro do Supabase ao buscar usuario do Tally:", erroUsuario);
      return res.status(500).json({ erro: "erro_ao_gravar_lancamento" });
    }
    if (!usuario) {
      return res.status(422).json({ erro: "usuario_nao_encontrado" });
    }
    if (!usuario.contas || usuario.contas.length === 0) {
      return res.status(422).json({ erro: "usuario_sem_conta" });
    }

    // 3) e 4) Upsert com ON CONFLICT DO NOTHING na coluna de indice unico.
    // Reenvio do mesmo submissionId nao insere e devolve lista vazia.
    // Dois envios simultaneos tambem nao duplicam: o banco decide, nao o codigo.
    const { data, error } = await supabase
      .from("lancamentos")
      .upsert(
        {
          usuario_id: usuario.usuario_id,
          conta_id: usuario.contas[0].conta_id,
          categoria_id: TALLY_CATEGORIA_ID,
          tipo: "saida",
          valor,
          data_lancamento: dataLancamento,
          descricao:
            typeof campos.descricao === "string" ? campos.descricao : null,
          submissao_tally: submissionId,
        },
        { onConflict: "submissao_tally", ignoreDuplicates: true }
      )
      .select("lancamento_id");

    if (error) {
      console.error("Erro do Supabase ao gravar lancamento do Tally:", error);
      return responderErroDoBanco(res, error, "erro_ao_gravar_lancamento");
    }

    // 5) Linha devolvida = gravou agora. Lista vazia = submissionId ja existia.
    return res.status(201).json({ duplicado: data.length === 0 });
  } catch (err) {
    console.error("Falha ao falar com o Supabase (Tally):", err);
    return res.status(500).json({ erro: "erro_ao_gravar_lancamento" });
  }
});

// Rota inexistente: responde JSON, no mesmo formato das outras respostas.
app.use((req, res) => {
  res.status(404).json({ erro: "rota_nao_encontrada" });
});

// Tratador de erros: nunca devolve stack trace nem caminho de arquivo.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err.type === "entity.parse.failed") {
    return res.status(400).json({ erro: "json_invalido" });
  }
  if (err.type === "entity.too.large") {
    return res.status(413).json({ erro: "corpo_muito_grande" });
  }
  console.error("Erro nao tratado:", err);
  return res.status(500).json({ erro: "erro_interno" });
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`API ouvindo na porta ${PORT}`);
});
