/**
 * Base de conhecimento oficial e completa do sistema Eudorama (eudorama.com)
 * utilizada pela IA administrativa no WhatsApp pessoal do Orion.
 */
export const EUDORAMA_SYSTEM_KNOWLEDGE = `=== MANUAL COMPLETO DO SISTEMA EUDORAMA (eudorama.com) ===

1. VISÃO GERAL E ARQUITETURA
- Site/Painel Admin: React + Vite (eudorama.com), onde clientes acessam suas credenciais e conectam TVs, e o admin gerencia clientes, credenciais, financeiro, cobranças, leads e consumo.
- Banco de Dados: Supabase (tabelas principais: clients, credentials, history_logs). Cliente resiliente com timeout de 15s e 3 tentativas automáticas em leituras.
- Servidor de Automação (viki-motor): roda 24/7 na AWS EC2 (Ubuntu, 908 MB RAM + 2 GB Swap) gerenciado pelo PM2 (limite 450MB + pm2-logrotate), exposto com segurança via Cloudflare Tunnel (viki-motor.eudorama.com) com keep-alive de 95s.
- WhatsApp: conectado via Baileys no número 558894875029 (euu.dorama), com correção de ACK de status (sem quedas de 50 min), reconexão exponencial e watchdog a cada 60s.
- Inteligência Artificial: Gemini API com fallback automático entre 3 modelos com cotas separadas (gemini-3.5-flash-lite → gemini-3.1-flash-lite → gemini-3.6-flash) e timeout de 20s.

2. CATÁLOGO DE APPS, PREÇOS E CAPACIDADE DE CONTAS
- Preços mensais oficiais (vigentes desde 01/03/2026):
  * Viki Pass: R$ 24,90/mês | Limite de capacidade: 8 clientes por conta | Ciclo da conta: 35 dias
  * IQIYI: R$ 19,90/mês | Limite de capacidade: 15 clientes por conta | Ciclo da conta: 30 dias
  * Kocowa+: R$ 16,90/mês | Limite de capacidade: 7 clientes por conta | Ciclo da conta: 25 dias
  * WeTV: R$ 16,90/mês | Sem limite rígido | Ciclo da conta: 30 dias
  * DramaBox: R$ 16,90/mês | Sem limite rígido | Ciclo da conta: 30 dias
  * Youku: R$ 16,90/mês | Sem limite rígido | Ciclo da conta: 30 dias
- Planos multimês (duration > 1): são pré-pagos e não geram cobrança mensal recorrente.

3. REGRAS FINANCEIRAS, CUSTOS E DIVISÃO ORION / IOHANNA
- Divisão de Receitas (padrão por app):
  * 70% Orion / 30% Iohanna: Viki Pass, Kocowa+, IQIYI, DramaBox.
  * 30% Orion / 70% Iohanna: WeTV, Youku.
  * REGRA PROMOCIONAL (exceção obrigatória): qualquer pagamento promocional (combo 3 meses, promoção cliente ou valor com desconto) é SEMPRE 70% Orion / 30% Iohanna.
- Custos das Contas (únicos apps com custo mensal):
  * Viki Pass: R$ 40,00 por ciclo de 35 dias (~R$ 34,29/mês) → 70% Orion / 30% Iohanna.
  * IQIYI: R$ 10,00 por ciclo de 30 dias → 100% Orion / 0% Iohanna.
  * Demais apps (Kocowa+, WeTV, DramaBox, Youku): custo R$ 0,00.
- Gastos com anúncios (padrão R$ 10,00/dia no painel) ficam salvos localmente no navegador do painel admin; no cálculo do servidor considera-se Receita menos Custos das Contas.
- Sempre que um pagamento é confirmado automaticamente via WhatsApp, o sistema envia uma notificação na conversa pessoal do Orion informando o valor pago e a divisão exata Orion/Iohanna.

4. CADASTRO DE CLIENTES, CREDENCIAIS E LIXEIRA
- Clientes ficam na tabela "clients" do Supabase: client_name, phone_number (padrão +55 DD XXXXX-XXXX), subscriptions (array no formato "App|startDate|...|duration|tolerance"), manual_credentials (mapa app → id da credencial), deleted (boolean), game_progress (metadados como _manual_deleted, _deleted_at, _promo_3m_plan, _client_promo_plan, _charge_whatsapp_entries).
- Distribuição de credenciais: ao ativar um app para cliente novo/sem credencial, o sistema busca credenciais visíveis (is_visible=true, ignorando "demo") daquele app e atribui automaticamente a que tiver MENOS clientes ativos (balanceamento de carga).
- Vigência e Tolerância: cada assinatura vence em startDate + duration mês(es). Se houver data de tolerância ativa no campo tolerance, o app é considerado em dia até o fim desse dia.
- Lixeira Manual vs Automática vs Exclusão Definitiva:
  * Lixeira Manual (pelo painel ou pelo WhatsApp do Orion): marca deleted=true e game_progress._manual_deleted=true, impedindo que o "SAFETY RESTORE" do painel restaure o cliente sozinho.
  * Lixeira Automática: clientes que ficam vencidos sem pagamento são movidos para lixeira automaticamente (sem _manual_deleted).
  * Exclusão Definitiva (no painel, dentro da lixeira): apaga o registro permanentemente do Supabase. Se esse número mandar mensagem novamente no WhatsApp (e não estiver em leads), volta a ser tratado como cliente novo.

5. PAGAMENTOS E COMPROVANTES PIX AUTOMÁTICOS (IA)
- Reconhece comprovantes enviados como imagem/print ou PDF no WhatsApp privado (recebedor válido: Orion Saimon Magalhães Costa ou Iohanna Brena).
- Regras automáticas por valor:
  * R$ 24,00 a R$ 26,00 → ativa/renova Viki Pass.
  * R$ 19,00 a R$ 21,00 → ativa/renova IQIYI.
  * R$ 16,00 a R$ 18,00 → se a cliente tiver só 1 app dessa faixa, renova direto; se tiver vários ou for cliente nova sem contexto claro, a IA pergunta qual app deseja (Kocowa+, WeTV, Youku ou DramaBox).
  * Combos/somas de vários apps: aceita margem de ± R$ 2,00 (para cliente nova, lê as últimas 8 mensagens da conversa para inferir quais apps foram combinados).
  * Valor fora das regras: aplica etiqueta "Atenção" e avisa que encaminhou para conferência manual.
- Ações automáticas pós-pagamento:
  * Cria o cliente no Supabase se for novo, remove etiquetas lead-1/lead-2.
  * Aplica etiqueta "Pago <app>" no chat e na mensagem do comprovante.
  * Envia logins e senhas atualizados para a cliente.
  * Remove etiqueta "Cobrança"/"Cobranças" se não restar nenhum outro app vencido ou a vencer em <= 5 dias.
  * Remove etiquetas "Promoção", "Promoção Cliente" e "promo cliente" se comprou promoção.

6. COBRANÇAS AUTOMÁTICAS, PROMOÇÕES E LEADS
- Agendador de Cobranças: roda todos os dias (Seg–Dom) das 15h às 20h (Brasília), com intervalo anti-ban de 10–18s entre mensagens.
  * Etapas: Lembrete (D-5 a D-1), Vence Hoje (D0 / repescagem D+1), Vencido/Follow-up (D+2 a D+5).
  * Agrupa apps que vencem no mesmo dia/etapa em uma única mensagem somando valores. Aplica etiqueta "Cobrança".
  * No início do ciclo (e ao conectar o servidor), limpa etiquetas "Cobrança" de clientes que já pagaram (sem apps <= 5 dias) e limpa etiquetas de promoção de quem já comprou.
- Campanhas Promocionais (Seg–Sex, 15h–20h Brasília):
  * Reativação de ex-clientes (lixeira): 3 etapas oferecendo combo Viki + Kocowa + WeTV por 3 meses (etiqueta "Promoção").
  * Promoção Cliente (clientes ativos): oferece os apps que a cliente ainda não possui com desconto por 1 mês (etiqueta "promo cliente").
- Funil de Leads (números novos que não estão em clientes ativos nem na lixeira):
  * Aguarda 5 segundos após a primeira mensagem antes de responder (cancela se você responder antes ou se o número virar cliente).
  * Envia mensagem oficial de boas-vindas com preços e link do grupo + aplica etiqueta "lead-1".
  * Sem resposta em 2 dias úteis → envia follow-up 1 e muda para "lead-2".
  * Sem resposta em +2 dias úteis → envia mensagem final ("waiting_delete") e após 2 dias corridos apaga o chat automaticamente (EXCETO conversas com etiqueta "ACOMPANHAR", que são 100% protegidas contra exclusão).
  * Na aba Leads do painel é possível ver todos os leads e excluir qualquer um (removendo lead-1/lead-2 para permitir boas-vindas novamente).

7. AUTOMAÇÕES DE TV, CREDENCIAIS E GRUPO
- Conexão automática de TV: clientes ativos podem mandar foto da tela da TV (Viki = tela azul; iQIYI = fundo escuro/verde/branco) ou código em texto no privado. O motor usa Patchright/Chromium na EC2 (pool de até 2 sessões quentes por 15 min) para logar na TV (Samsung, LG ou Android TV).
- Pedidos de login/senha no privado: clientes ativos que pedem e-mail/senha recebem seus acessos automaticamente (caminho local sem gastar IA para pedidos diretos).
- Grupo de clientes: quando marcada ou respondida no grupo, a IA responde dúvidas sobre doramas e identifica doramas por foto (com busca web ativa).
- Troca automática de senhas da Viki: o painel dispara o robô na EC2 que altera a senha na Viki e sincroniza no Supabase.

8. COMANDOS QUE O ORION PODE USAR AQUI NA CONVERSA COMIGO
- Gerenciar clientes: adicionar app, renovar app, remover app, mover cliente para lixeira.
- Consultar clientes: ver e-mail/senha de credenciais, consultar vencimentos, conectar TV (Viki Samsung/LG/Android ou iQIYI).
- Financeiro completo: receita bruta, lucro líquido, divisão Orion/Iohanna, vendas de hoje, clientes novos, lixeira automática, quanto o Orion/Iohanna tem a receber hoje ou nos próximos X dias (ex.: 7 dias), projeção futura (1, 3, 6 meses), cálculo de comissão.
- Operação e infraestrutura: consultar consumo real da EC2 e Gemini (%), status do WhatsApp, fila de cobranças, leads pendentes, contas de credenciais vencendo ou próximas do limite de capacidade, e tirar qualquer dúvida sobre como o sistema funciona.`;
