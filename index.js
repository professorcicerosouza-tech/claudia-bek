require("dotenv").config();

const express = require("express");
const { createClient } = require("@supabase/supabase-js");

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;

if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error(
    "Defina SUPABASE_URL e SUPABASE_KEY no ambiente (veja .env.example)."
  );
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { persistSession: false },
});

const app = express();
app.use(express.json());

app.get("/health", (req, res) => {
  res.status(200).json({
    servico: "financas-claudia",
    versao: "1.2.0",
  });
});

app.post("/lancamentos", async (req, res) => {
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
      return res.status(500).json({ erro: error.message });
    }

    return res.status(201).json({ lancamento_id: data.lancamento_id });
  } catch (err) {
    console.error("Falha ao falar com o Supabase:", err);
    return res.status(500).json({ erro: err.message || "erro_interno" });
  }
});

// Usuario fixo enquanto a API nao tem login (a Claudia e o usuario 1).
const USUARIO_PADRAO = 1;
const FORMATO_MES = /^(\d{4})-(0[1-9]|1[0-2])$/;

// Soma em centavos para nao acumular erro de ponto flutuante.
function somarValores(lista) {
  const centavos = lista.reduce(
    (total, item) => total + Math.round(Number(item.valor) * 100),
    0
  );
  return centavos / 100;
}

app.get("/transacoes", async (req, res) => {
  const mes = req.query.mes;
  const partes = typeof mes === "string" ? FORMATO_MES.exec(mes) : null;

  if (!partes) {
    return res.status(400).json({
      erro: "mes_invalido",
      formato_esperado: "AAAA-MM, por exemplo 2025-05",
    });
  }

  const ano = Number(partes[1]);
  const numeroMes = Number(partes[2]);
  const inicio = `${mes}-01`;
  const proximoAno = numeroMes === 12 ? ano + 1 : ano;
  const proximoMes = numeroMes === 12 ? 1 : numeroMes + 1;
  const fim = `${proximoAno}-${String(proximoMes).padStart(2, "0")}-01`;

  try {
    const { data, error } = await supabase
      .from("lancamentos")
      .select(
        "lancamento_id, usuario_id, conta_id, categoria_id, tipo, valor, data_lancamento, descricao"
      )
      .eq("usuario_id", USUARIO_PADRAO)
      .gte("data_lancamento", inicio)
      .lt("data_lancamento", fim)
      .order("data_lancamento", { ascending: true })
      .order("lancamento_id", { ascending: true });

    if (error) {
      console.error("Erro do Supabase ao listar lancamentos:", error);
      return res.status(500).json({ erro: error.message });
    }

    const entrada = somarValores(data.filter((l) => l.tipo === "entrada"));
    const saida = somarValores(data.filter((l) => l.tipo === "saida"));

    return res.status(200).json({
      mes,
      usuario_id: USUARIO_PADRAO,
      quantidade: data.length,
      lancamentos: data,
      totais: {
        entrada,
        saida,
        saldo: Math.round((entrada - saida) * 100) / 100,
      },
    });
  } catch (err) {
    console.error("Falha ao falar com o Supabase:", err);
    return res.status(500).json({ erro: err.message || "erro_interno" });
  }
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`API ouvindo na porta ${PORT}`);
});
