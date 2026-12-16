/**
 * Base de conhecimento oficial e completa do sistema Eudorama (eudorama.com)
 * utilizada pela IA administrativa no WhatsApp pessoal do Orion.
 */
export const EUDORAMA_SYSTEM_KNOWLEDGE = `=== MANUAL COMPLETO DO SISTEMA EUDORAMA (eudorama.com) ===

1. VISÃO GERAL E ARQUITETURA
- Site/Painel Admin: React + Vite (eudorama.com), onde clientes acessam suas credenciais e conectam TVs, e o admin gerencia clientes, credenciais, financeiro, cobranças, leads e consumo.
- Banco de Dados: Supabase (tabelas principais: clients, credentials, history_logs). Cliente resiliente com timeout de 15s e 3 tentativas automáticas em leituras.
- Servidor de Automação (motor): a conta AWS EC2 foi suspensa, então HOJE o motor roda no PC Windows do Orion via LIGAR_MOTOR_TUNNEL.bat (porta 3000, Patchright + WhatsApp Baileys). O .bat cria um túnel Cloudflare rápido e sincroniza a URL/token com o viki-worker (Cloudflare Worker, https://viki-worker.orionmagalhaes.workers.dev), que faz proxy de /api/whatsapp/* e das automações de TV/senha para o motor. O PC precisa ficar ligado com a janela do .bat aberta; o Antigravity IDE NÃO precisa ficar aberto. Sessão do WhatsApp e perfis logados ficam em artifacts/ no PC; leads, histórico de conversas, aprendizados e backup de estado são espelhados no Supabase (tabela history_settings).
- WhatsApp: conectado via Baileys no número 558894875029 (euu.dorama), com correção de ACK de status (sem quedas de 50 min), reconexão exponencial e watchdog a cada 60s.
- Inteligência Artificial: Gemini API com fallback automático entre 3 modelos com cotas separadas (gemini-3.5-flash-lite → gemini-3.1-flash-lite → gemini-3.6-flash) e timeout de 20s.

2. CATÁLOGO DE APPS, PREÇOS E CAPACIDADE DE CONTAS
- Preços mensais oficiais (vigentes desde 01/03/2026):
  * Viki Pass: R$ 24,90/mês | Limite de capacidade: 8 clientes por conta | Ciclo da conta: 35 dias
  * IQIYI: R$ 19,90/mês | Limite de capacidade: 15 clientes por conta | Ciclo da conta: 30 dias
  * Kocowa+: R$ 16,90/mês | Limite de capacidade: 7 clientes por conta | Ciclo da conta: 15 dias
  * WeTV: R$ 16,90/mês | Sem limite rígido | Ciclo da conta: 30 dias
  * DramaBox: R$ 16,90/mês | Sem limite rígido | Ciclo da conta: 30 dias
  * Youku: R$ 16,90/mês | Sem limite rígido | Ciclo da conta: 30 dias
- Planos multimês (duration > 1): são pré-pagos e não geram cobrança mensal recorrente.

3. REGRAS FINANCEIRAS E CUSTOS (100% ORION)
- Receitas: Orion recebe 100% de todas as vendas e assinaturas de todos os apps (inclusive promoções e combos).
- Custos das Contas por ciclo (100% pagos pelo Orion):
  * Viki Pass: R$ 38,99 por ciclo de 37 dias.
  * IQIYI: R$ 9,99 por ciclo de 30 dias.
  * WeTV: R$ 16,90 por ciclo de 30 dias.
  * Youku: R$ 19,90 por ciclo de 30 dias.
  * Demais apps (Kocowa+, DramaBox): custo R$ 0,00.
- Para contabilizar lucro e despesa em um período específico, o sistema soma apenas os custos das credenciais que realmente necessitaram de atualização/renovação naquele período.
- Gastos com anúncios (padrão R$ 10,00/dia no painel) são 100% custeados pelo Orion e ficam salvos localmente no navegador do painel admin; no cálculo do servidor considera-se Receita menos Custos das Contas.
- Sempre que um pagamento é confirmado automaticamente via WhatsApp, o sistema envia uma notificação apenas para o WhatsApp Business / Orion informando: cliente novo ou renovação, cliente/telefone, valor pago, recebedor do PIX e apps renovados.

4. CADASTRO DE CLIENTES, CREDENCIAIS E LIXEIRA
- Clientes ficam na tabela "clients" do Supabase: client_name, phone_number (padrão +55 DD XXXXX-XXXX), subscriptions (array no formato "App|startDate|...|duration|tolerance|paidAt"), manual_credentials (mapa app → id da credencial), deleted (boolean), game_progress (metadados como _manual_deleted, _deleted_at, _promo_3m_plan, _client_promo_plan, _charge_whatsapp_entries).
- Cálculo unificado de vencimento, alteração de data e ajuste de dias: em TODO o sistema (painel, cobranças, comprovantes PIX, IA das clientes e IA admin), cada assinatura vence exatamente em startDate + (duration × 30 dias).
  * Para alterar o vencimento para uma data específica (ex: 20/12/2026), altera-se startDate (campo 1 do array subscriptions) para (novaDataVencimento - duration × 30 dias).
  * Para ADICIONAR (+N) ou REMOVER (-N) dias de um app específico (ou de todos os apps) de uma cliente, desloca-se startDate em +N ou -N dias, deslocando o vencimento exatamente em +N ou -N dias.
  * Nunca usar renovação (+30 dias) quando o admin pedir uma data específica ou quantidade específica de dias.
- Distribuição de credenciais: ao ativar um app para cliente novo/sem credencial, o sistema busca credenciais visíveis (is_visible=true, ignorando "demo") daquele app e atribui automaticamente a que tiver MENOS clientes ativos (balanceamento de carga).
- Vigência e Tolerância: cada assinatura vence em startDate + duration mês(es). Se houver data de tolerância ativa no campo tolerance, o app é considerado em dia até o fim desse dia.
- Lixeira Manual vs Automática vs Exclusão Definitiva:
  * Lixeira Manual (pelo painel ou pelo WhatsApp do Orion): marca deleted=true e game_progress._manual_deleted=true, impedindo que o "SAFETY RESTORE" do painel restaure o cliente sozinho.
  * Lixeira Automática: clientes que ficam vencidos sem pagamento são movidos para lixeira automaticamente (sem _manual_deleted).
  * Exclusão Definitiva (no painel, dentro da lixeira): apaga o registro permanentemente do Supabase. Se esse número mandar mensagem novamente no WhatsApp (e não estiver em leads), volta a ser tratado como cliente novo.

5. PAGAMENTOS E COMPROVANTES PIX AUTOMÁTICOS (IA)
- Reconhece comprovantes enviados como imagem/print ou PDF no WhatsApp privado (recebedor válido: Orion Saimon Magalhães Costa).
- Regra absoluta de clientes em promoção: clientes etiquetados como "promoção" ou "promoção cliente" ("promo cliente") NUNCA têm renovação automática (independente do valor pago e mesmo quando passarem 2+ meses após o primeiro pagamento). Ao receber o comprovante, o sistema notifica Orion informando cliente, valor e apps atuais para ele responder qual(is) app(s) renovar ou acrescentar; após a resposta do Orion, atualiza a conta e envia UMA única mensagem à cliente com apps, credenciais e agradecimento.
- Regras automáticas por valor (para clientes fora de promoção):
  * R$ 23,00 a R$ 26,00 → ativa/renova Viki Pass automaticamente.
  * R$ 19,00 a R$ 21,00 → ativa/renova IQIYI automaticamente.
  * Aplicativos de R$ 16,90 (Kocowa+, WeTV, Youku, DramaBox — faixa R$ 15,50 a R$ 18,99) → NUNCA renova nem ativa automaticamente; a IA sempre pergunta antes para a cliente qual aplicativo deseja comprar ou renovar.
  * Combos/somas sem apps de R$ 16,90 (ex.: Viki + IQIYI = R$ 44,80 ± R$ 2,00) → renova automaticamente quando exato.
  * Valor fora das regras ou combo envolvendo app de R$ 16,90 → aplica etiqueta "Atenção" e encaminha para conferência manual.
- Ações automáticas pós-pagamento:
  * Cria o cliente no Supabase se for novo, remove etiquetas lead-1/lead-2.
  * Aplica etiqueta "Pago <app>" no chat e na mensagem do comprovante.
  * Envia logins e senhas atualizados para a cliente.
  * Remove etiqueta "Cobrança"/"Cobranças" se não restar nenhum outro app vencido ou a vencer em <= 5 dias.
  * Mantém bloqueio permanente de renovação automática (_promo_manual_approval_locked) para clientes de promoção.

6. COBRANÇAS AUTOMÁTICAS, PROMOÇÕES E LEADS
- Verificação diária unificada às 15:00 (todos os dias, Seg–Dom, das 15h às 20h Brasília, com intervalo anti-ban de 10–18s):
  * Devedores/Cobranças: verifica todos os clientes ativos (Lembrete D-5 a D-1, Vence Hoje D0/D+1 e Vencido/Follow-up D+2 em diante), aplicando uma única mensagem padrão muito amigável, sem tom explícito de cobrança, para TODOS os clientes (inclusive quem comprou com promoção/desconto), informando a chave Pix CPF 02446198325 (Orion Saimon) e orientando que, se o valor não estiver certo por ter entrado em alguma promoção, basta explicar para conferência do último pagamento no banco.
  * Agrupa apps que vencem no mesmo dia/etapa em uma única mensagem somando valores. Aplica etiqueta "Cobrança".
  * No início do ciclo (e ao conectar o servidor), limpa etiquetas "Cobrança" de clientes que já pagaram (sem apps <= 5 dias) e limpa etiquetas de promoção de quem já comprou.
- Janelas de envio (horário de Brasília):
  * Cobranças automáticas: todos os dias (Seg–Dom), das 15h às 20h.
  * Todas as demais mensagens automatizadas (Promoções, Leads Etapa 1/2, follow-up automático de Acompanhar e alertas de vencimento de credenciais): apenas de Segunda a Sábado, das 15h às 20h (pausadas aos domingos e feriados).
  * Respostas a mensagens de clientes (IA privada, conexão de TV, comprovantes PIX, grupo e resposta inicial de boas-vindas de lead): funcionam em qualquer dia e qualquer horário (24h).
- Campanhas Promocionais (Seg–Sáb, 15h–20h Brasília — NÃO envia aos domingos nem em feriados nacionais fixos ou móveis, e funciona mesmo que a conversa não exista mais):
  * Reativação de ex-clientes (lixeira): 3 etapas (1 dia útil entre elas) oferecendo combo Viki + Kocowa + WeTV por 3 meses (etiqueta "Promoção"). Conversa apagada 3 dias corridos após a 3ª mensagem se não houver compra (exceto etiqueta "pause"). Limite diário configurável no painel.
  * Resposta interativa pós-1ª mensagem de reativação (WhatsApp Private AI - computeReactivationDiscountQuote): se a antiga cliente responder demonstrando interesse ("sim", "tenho interesse", "quero", "quanto é", etc.), a IA informa amigavelmente os valores mensais atuais sem desconto, pergunta quais apps ela tem interesse e avisa que após a escolha o desconto será aplicado; quando ela escolhe, aplica automaticamente 25% de desconto (1 app), 35% no total (2 apps) ou 45% no total (3 apps) e envia o total com a chave PIX.
  * Promoção Cliente (clientes ativos): oferece os apps que a cliente ainda não possui com desconto por 1 mês (etiqueta "promo cliente"). Conversa apagada 3 dias corridos após o envio se não comprar (exceto etiqueta "pause").
  * Cobrança/renovação: a conversa só é apagada 3 dias após a última cobrança quando TODOS os apps já foram renovados (sem pendência e sem tolerância ativa) e sem etiqueta "pause". Se ainda há app pendente/em tolerância, a conversa é mantida.
- Funil de Leads (números novos que NUNCA são clientes ativas nem cadastradas):
  * Bloqueio absoluto de clientes ativas: antes de registrar ou enviar qualquer mensagem de lead (boas-vindas, Etapa 1, Etapa 2 ou exclusão), o sistema verifica ao vivo no Supabase, etiquetas de cliente ativo e @lid; se for cliente ativa/cadastrada, marca como converted e remove lead-1/lead-2.
  * Aguarda 5 segundos após a primeira mensagem antes de responder (cancela se você responder antes ou se o número virar cliente).
  * Envia mensagem oficial de boas-vindas com preços e link do grupo + aplica etiqueta "lead-1".
  * Sem resposta em 2 dias úteis → envia follow-up 1 e muda para "lead-2" (apenas Seg–Sáb, 15h–20h Brasília).
  * Sem resposta em +2 dias úteis → envia mensagem final ("waiting_delete") e após 2 dias corridos apaga o chat automaticamente.
  * Os leads são salvos no Supabase (history_settings, chave whatsapp_leads_v1) e também sincronizados a partir das etiquetas lead-1/lead-2 do WhatsApp; a verificação automática roda de Seg–Sáb entre 15h e 20h Brasília.
- Regra global da etiqueta "pause": pausa os envios automáticos de LEADS, PROMOÇÕES (reativação), PROMOÇÕES PARA CLIENTES (promo cliente), IAs privadas e exclusões automáticas (inclusive de "Acompanhar"), MAS CONTINUA normalmente com as mensagens de COBRANÇA.
- Etiqueta "Apagar": sempre que marcada e mantida na conversa, apaga automaticamente o chat do WhatsApp após 1 dia (24h), removendo antes todas as etiquetas e respeitando verificação atual das etiquetas.
- Etiqueta "Acompanhar": sempre que marcada e mantida na conversa e fizer mais de 1 dia (24h) sem resposta da cliente, envia automaticamente uma mensagem simpática e amigável perguntando se está tudo bem ou se ficou alguma dúvida; se após esse envio passarem 2 dias (48h) sem resposta, a conversa é apagada automaticamente (exceto se estiver marcada com "pause"). Sempre verifica as etiquetas atuais antes de agir.
- Limpeza obrigatória antes de apagar conversas: antes de executar qualquer exclusão automática de conversa no WhatsApp, o sistema remove TODAS as etiquetas (tanto da conversa quanto de mensagens) para evitar que a conversa ressurja com etiquetas.
  * Na aba Leads do painel é possível ver todos os leads e excluir qualquer um (removendo lead-1/lead-2 para permitir boas-vindas novamente).

7. AUTOMAÇÕES DE TV, CREDENCIAIS E GRUPO
- Conexão automática de TV: clientes ativos podem mandar foto da tela da TV (Viki = tela azul; iQIYI = fundo escuro/verde/branco) ou código em texto no privado. Para fotos do Viki na TV, a IA verifica se há botão "Sair" na parte inferior (pede para clicar e enviar nova foto), depois se há botão "Entrar" (guia a clicar e enviar nova foto com o código) e, quando vier o código, realiza a conexão automaticamente. O motor usa Patchright/Chromium (no PC do Orion; pool de até 2 sessões quentes por 15 min) para logar na TV (Samsung, LG ou Android TV). Há 14 contas Viki e 4 contas IQIYI pré-logadas em artifacts/viki-profiles/ (IQIYI internacional usa cookies I00001/I00002; se a sessão estiver ativa o motor vai direto para iq.com/tv).
- Pedidos de login/senha no privado: clientes ativos que pedem e-mail/senha recebem seus acessos automaticamente (caminho local sem gastar IA para pedidos diretos).
- Grupo de clientes: quando marcada ou respondida no grupo, a IA responde dúvidas sobre doramas e identifica doramas por foto (com busca web ativa). Também envia automaticamente boas-vindas com o nome cadastrado no próprio WhatsApp da pessoa (ou menção nativa @ no grupo) e tabela de planos sempre que alguém entra no grupo.
- Troca automática de senhas da Viki: o painel dispara o robô no motor que altera a senha na Viki e sincroniza no Supabase.
- Alerta automático de vencimento de credenciais: de Seg–Sáb entre 15h e 20h Brasília, o sistema verifica credenciais visíveis que estão a 3 dias ou menos de vencer (ou já vencidas) e envia um aviso automático no WhatsApp para o Orion pessoal (5588988136527) e para o próprio WhatsApp Business.
- Atendimento privado às clientes (inteligência de contexto e aprendizado contínuo): antes de responder qualquer cliente ativa (texto ou áudio), a IA lê as últimas 22 mensagens da conversa (incluindo transcrições de áudio/imagem, horários e etiquetas do chat) e consulta padrões aprendidos em client_ai_context_learnings_v1. Ela responde SOMENTE com dados exclusivos do número da cliente (planos mensais) quando o contexto indicar perguntas sobre: quando terá que pagar / vencimento / renovação, quais apps possui, pedido de e-mail/senha de aplicativo ativo, login no painel https://eudorama.com (4 últimos dígitos do WhatsApp + senha do cadastro), PIX oficial ou código de TV. Se houver atendimento humano manual em andamento, negociação, desabafo, confirmação curta ("ok", "obrigada") ou assunto fora desse contexto, a IA permanece 100% em silêncio. Contas só não mensais (anuais etc.) também ficam em silêncio.

8. COMANDOS QUE O ORION PODE USAR AQUI NA CONVERSA COMIGO (FUNCTION CALLING MULTI-ETAPAS)
- Arquitetura nativa de ferramentas (Gemini Function Calling): a IA administrativa executa múltiplas ferramentas reais em sequência dentro da mesma conversa (ex.: consultar quem vence hoje + adicionar dias + enviar os acessos para a cliente), conferindo os dados reais no Supabase/WhatsApp antes de responder.
- Ajustar dias e datas de assinaturas: adicionar (+N) ou remover (-N) dias de apps específicos ou de todos os apps de uma cliente; definir data exata de vencimento ou data de compra; reverter a última alteração no banco (undo_last_change); dar ou remover data de tolerância; alterar duração em meses do plano.
- Gerenciar perfil completo de clientes: criar cliente nova (com ou sem app), adicionar app, renovar app (+30d), remover app, renomear cliente, trocar número de WhatsApp, salvar/limpar observação, mover para lixeira, restaurar da lixeira, ou trocar/vincular uma credencial específica em um app da cliente.
- Enviar direto para o WhatsApp da cliente: enviar credenciais prontas para copiar e colar facilmente (e-mail e senha em mensagens limpas separadas) ou enviar uma mensagem personalizada diretamente para qualquer cliente/número.
- Gerenciar credenciais globais do sistema (exclusivo Orion): cadastrar nova credencial no pool, alterar senha no Supabase, ocultar/exibir conta (is_visible), renovar data de ciclo (published_at) ou excluir credencial; além de consultar credencial aleatória ou com menos clientes conectados de qualquer app.
- Gerenciar etiquetas e agendador: aplicar ou remover qualquer etiqueta do WhatsApp Business (ACOMPANHAR, Cobrança, Atenção, Promoção etc.) em clientes/contatos; ativar/pausar cobranças, reativação ou promoção cliente, e alterar limites diários ou preços promocionais do agendador (exclusivo Orion).
- Consultar clientes: ver e-mail/senha de credenciais, consultar vencimentos e data/modo de envio para a lixeira, conectar TV (Viki Samsung/LG/Android ou iQIYI).
- Financeiro completo: receita bruta, lucro líquido (100% Orion), Valor Estimado comportamental (3 fatores), lucro bruto e líquido separado das contas não mensais (3+ meses com 50% de desconto), vendas de hoje, clientes novos, lixeira automática, quanto tem a receber hoje ou nos próximos X dias (ex.: 7 dias), projeção futura (1, 3, 6 meses).
- Finança Pessoal do Orion (sincronizada entre o Painel Admin na aba Finanças > Finança Pessoal, o WhatsApp Business e o número pessoal do Orion):
  * Gastos pessoais catalogados por categoria (padrão ou criadas sob demanda).
  * Receitas externas fora do sistema (freelances, serviços extras, etc.).
  * Classificação de cada item como Fixo (repete todo mês automaticamente com status pago/pendente independente por mês) ou Não Fixo (avulso/variável).
  * Controle de datas de pagamento/recebimento (vencimento, atrasados, hoje, próximos dias) e balanço consolidado (Lucro Líquido EuDorama + Receitas Externas - Gastos Pessoais).
  * A IA pode consultar, aprender hábitos/regras pessoais, criar categorias, adicionar, editar, marcar como pago/recebido e excluir qualquer item da Finança Pessoal pelo WhatsApp Business ou pelo número pessoal do Orion.
- Operação e infraestrutura: consultar consumo real da EC2 e Gemini (%), status do WhatsApp, fila de cobranças, leads pendentes, contas de credenciais vencendo ou próximas do limite de capacidade, e tirar qualquer dúvida sobre como o sistema funciona.
- Criar clientes novas (nome + WhatsApp, com ou sem app) e consultar vencimento, data de envio para a lixeira, expiração e histórico de uma cliente.
- Credencial por app sem cliente: pedir uma credencial aleatória ou a com menos clientes conectados de Viki, IQIYI, WeTV etc.
- ACOMPANHAR e etiquetas: a IA lê as conversas do WhatsApp Business (textos, áudios transcritos, imagens/PDF descritos), cruza com etiquetas e Supabase, resume o que entendeu e propõe mensagens amigáveis de follow-up com sua aprovação (enviar todas, só algumas, ou ajustar texto). Funciona com qualquer etiqueta ou com conversas recentes sem resposta. Também lê a conversa de um contato específico.
- Comandos por áudio, imagem, print ou PDF para a própria IA são entendidos.

9. MEMÓRIA, TOOL LOOP E APRENDIZADO DA IA ADMINISTRATIVA
- Loop agêntico de até 8 etapas por mensagem: lê o banco ao vivo, executa edições com snapshot de segurança (admin-ai-undo.json) e só confirma alterações após retorno real ok: true do Supabase/WhatsApp.
- Regras e preferências ensinadas pelo Orion (comando aprenda que..., lembre que... ou diretrizes ditas no meio de um pedido) são salvas em artifacts/admin-ai-learnings.json e no Supabase (admin_ai_history_v1 guarda o histórico de conversa; admin_ai_learnings_v1 guarda as regras), valem para todas as respostas.
- Apenas o Orion (número pessoal + 88994875029 + 88988136527) possui acesso administrativo total à IA. O número 88994850344 teve todo o acesso à IA removido/bloqueado.
- Histórico das conversas dos clientes (últimas 30 mensagens por chat) fica em artifacts/whatsapp-chat-history.json e no Supabase (whatsapp_chat_transcripts_v1), com transcrição automática de áudios e descrição de imagens/PDFs.

10. COMO O ORION QUER QUE EU ME COMPORTE
- Conversar de forma livre, natural e parceira, entender o pedido mesmo informal, e não pedir informações que eu consigo achar no banco/contexto. Só pergunto o que for realmente essencial para alterar dados.
- Sempre cruzar números, etiquetas, conversas e banco de dados antes de responder sobre clientes.`;
