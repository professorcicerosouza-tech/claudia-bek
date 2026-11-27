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
    versao: "1.1.0",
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

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`API ouvindo na porta ${PORT}`);
});
