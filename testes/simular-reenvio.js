/**
 * Testes da correção do "Aguardando mensagem".
 *
 * Duas rodadas do bug, duas correções.
 *
 * A primeira: o bot enviava a mensagem e matava o processo 7 segundos depois. Quando um
 * aparelho não conseguia descriptografar, ele pedia o reenvio (retry receipt) e não tinha
 * mais ninguém do outro lado para atender.
 *
 * A segunda, medida no volume no domingo 02/08: o Baileys marca o aparelho como "já recebeu
 * a chave de grupo" ANTES de conseguir cifrar para ele, e grava esse mapa no disco de
 * qualquer jeito. De manhã os 845 aparelhos foram marcados; à noite o mapa foi lido cheio, a
 * lista de destinatários da chave ficou vazia, e a mensagem saiu sem distribuir chave para
 * ninguém. Quem falhou de manhã estava condenado a falhar de novo à noite. A correção é não
 * confiar no mapa: leitura sempre vazia, gravação descartada, todo envio redistribui.
 *
 * Aqui roda o whatsapp.js de verdade, trocando só o @whiskeysockets/baileys por um socket
 * falso que o teste controla.
 *
 * Uso: node testes/simular-reenvio.js          (com FORCAR_SESSOES desligado)
 *      FORCAR_SESSOES=1 node testes/simular-reenvio.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

// Precisa vir antes de qualquer require do projeto: os módulos leem estas variáveis no
// carregamento.
const DIR_TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'culto-teste-'));
process.env.AUTH_DIR = DIR_TEMP;
process.env.WHATSAPP_GROUP_NAME = 'grupo@g.us';
process.env.DIAG_DIR = path.join(DIR_TEMP, 'diagnostico');
// Os tempos são folgados de propósito. O que se mede aqui é diferença de comportamento
// (cortou ou não cortou, esticou ou não esticou), e valores apertados deixariam um pico de
// carga da máquina confundir os dois casos.
process.env.RETRY_GRACE_MS = '1000';      // piso da janela
process.env.RETRY_QUIET_MS = '600';       // silêncio necessário para encerrar
process.env.RETRY_GRACE_MAX_MS = '5000';  // teto
process.env.RETRY_PASSO_MS = '25';        // granularidade da espera
process.env.RETRY_GRACE_SIGTERM_MS = '50';
process.env.ESPERA_APOS_CONECTAR_MS = '0';
process.env.CONEXAO_TIMEOUT_MS = '2000';
process.env.PASSIVO_REANUNCIO_MS = '150';  // reforço do anúncio passivo, rápido para o teste
process.env.VERSAO_TIMEOUT_MS = '200';     // prazo da busca da versão do WhatsApp Web
process.env.ENVIO_TIMEOUT_MS = '600';      // prazo de ponta a ponta de um envio
process.env.BAILEYS_LOG_LEVEL = 'silent';

const FORCANDO = process.env.FORCAR_SESSOES === '1';

// ── Stub do Baileys ──────────────────────────────────────────────────────────
const CAMINHO_BAILEYS = require.resolve('@whiskeysockets/baileys');
const baileysReal = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');

let contadorId = 0;
let socketsCriados = [];
// Como o próximo socket deve se comportar: 'abre' (normal) ou 'fecha-antes' (cai sem abrir).
let comportamentoConexao = 'abre';
// Faz o groupMetadata falhar, para provar que o preparo nunca segura o link.
let metadataQuebrado = false;
// Faz o query de iq falhar, para provar que o anúncio de sessão passiva nunca segura o link.
let queryQuebrado = false;
// Pendura o sendMessage para sempre. Reproduz o travamento silencioso do domingo 16/08, em
// que a janela inteira congelou dentro de um await que nunca voltou.
let envioPendurado = false;
// Atrasa o sendMessage por N ms mas deixa ele COMPLETAR: é o envio que estoura o prazo do
// enviarMensagem e conclui depois — a mensagem chega ao grupo com o chamador já vendo erro.
let envioAtrasadoMs = 0;
// Pendura a busca da versão do WhatsApp Web, que no Baileys é um fetch sem prazo nenhum.
let versaoPendurada = false;
// O que o web.whatsapp.com/sw.js "responde": 'falha' (padrão, o teste nunca sai para a rede),
// 'pendura', ou o texto do service worker.
let revisaoAoVivo = 'falha';
// O whatsapp.js usa https.get (não fetch, ver baixarTexto); o stub entra no mesmo objeto de
// módulo que ele recebe no require.
require('https').get = (url, opcoes, aoResponder) => {
  const { EventEmitter } = require('events');
  const req = new EventEmitter();
  req.setTimeout = () => req;
  req.destroy = (err) => req.emit('error', err);
  if (revisaoAoVivo === 'falha') {
    setImmediate(() => req.emit('error', new Error('sem rede no teste')));
  } else if (revisaoAoVivo !== 'pendura') {
    const res = new EventEmitter();
    res.statusCode = revisaoAoVivo === 'http400' ? 400 : 200;
    res.resume = () => {};
    res.setEncoding = () => {};
    setImmediate(() => {
      aoResponder(res);
      if (res.statusCode === 200) {
        res.emit('data', revisaoAoVivo);
        res.emit('end');
      }
    });
  }
  return req;
};
let gravacoesConcluidas = 0;
let gravacoesIniciadas = 0;
// Categorias que chegaram ao armazenamento de verdade, depois de passar pelo whatsapp.js.
let categoriasGravadas = [];
// Faz o papel do volume: guarda o que foi gravado e devolve nas leituras seguintes. Sem
// isto o teste da memória de distribuição seria vacuoso, porque a segunda leitura nunca
// enxergaria o mapa que a primeira gravou, que é exatamente o bug do domingo 02/08.
let armazenamento = {};

const PARTICIPANTES = ['pessoa1@lid', 'pessoa2@lid', 'pessoa3@lid'];

function criarSocketFalso(opcoes) {
  const ouvintes = new Map();

  const sock = {
    opcoes,
    encerrado: false,
    enviadas: [],
    // Quantos aparelhos o Baileys veria como "já tem a chave" no início de cada envio.
    jaTinhamChave: [],
    sessoesForcadas: [],
    // Quantas vezes o grupo foi medido. Serve para provar que o preparo roda na subida e não
    // se repete no envio, valendo com o FORCAR_SESSOES ligado ou desligado.
    medicoes: 0,
    // Os iq crus que o whatsapp.js mandou por conta própria. Hoje só o de sessão passiva.
    iqs: [],
    ev: {
      on: (evento, handler) => {
        if (!ouvintes.has(evento)) ouvintes.set(evento, []);
        ouvintes.get(evento).push(handler);
      },
    },
    // O end() do Baileys é async e leva um tempo real. Se o whatsapp.js não aguardar,
    // o encerrarSessao volta com o socket ainda aberto, e o teste pega isso.
    // O whatsapp.js escuta CB:receipt direto no ws para saber que chegou pedido de reenvio.
    // No Baileys real o ws é um EventEmitter; aqui basta o mesmo contrato.
    ws: new (require('events').EventEmitter)(),
    end: async () => {
      // O resumo precisa já refletir ESTA sessão AQUI. Ele era gravado depois do end e da
      // drenagem, e o Fly matou o processo no meio da drenagem justamente na execução mais
      // interessante, levando o diagnóstico junto. Comparar por id, e não por existência do
      // arquivo: o nome do resumo é o mesmo para o processo inteiro, então um cenário
      // anterior já teria deixado um arquivo lá e a checagem passaria à toa.
      sock.resumoNoEnd = null;
      try {
        const nome = fs.readdirSync(process.env.DIAG_DIR).find(a => a.startsWith('resumo-'));
        if (nome) sock.resumoNoEnd = JSON.parse(fs.readFileSync(path.join(process.env.DIAG_DIR, nome), 'utf-8'));
      } catch { /* ainda não existe */ }
      await new Promise(r => setTimeout(r, 60));
      sock.encerrado = true;
    },
    query: async (no) => {
      sock.iqs.push(no);
      if (queryQuebrado) throw new Error('servidor não respondeu');
      return { tag: 'iq', attrs: { type: 'result' } };
    },
    groupFetchAllParticipating: async () => ({ 'grupo@g.us': { subject: 'Avisos' } }),
    groupMetadata: async () => {
      sock.medicoes++;
      if (metadataQuebrado) throw new Error('grupo indisponível');
      return { participants: PARTICIPANTES.map(id => ({ id })) };
    },
    getUSyncDevices: async (ids) => ids.map(id => ({ jid: id })),
    assertSessions: async (jids, force) => {
      sock.sessoesForcadas.push({ quantidade: jids.length, force: !!force });
    },
    sendMessage: async (jid, conteudo) => {
      if (envioPendurado) return new Promise(() => {});
      if (envioAtrasadoMs) {
        const espera = envioAtrasadoMs;
        await new Promise(r => setTimeout(r, espera));
      }
      const id = `MSGFALSA${++contadorId}`;

      // Reproduz o que o Baileys faz no ramo de grupo do relayMessage: lê a memória de
      // distribuição, decide quem ainda precisa da chave, e grava o mapa de volta.
      const memoria = await opcoes.auth.keys.get('sender-key-memory', [jid]);
      sock.jaTinhamChave.push(Object.keys(memoria?.[jid] || {}).length);
      await opcoes.auth.keys.set({
        'sender-key-memory': { [jid]: Object.fromEntries(PARTICIPANTES.map(p => [p, true])) },
      });

      // O relay também grava estado de sinal de verdade. É o que dá sentido ao teste de
      // drenagem: sem esperar essa gravação, o process.exit deixa o ratchet defasado.
      await opcoes.auth.keys.set({ session: { [`sessao-${id}`]: { ratchet: contadorId } } });

      sock.enviadas.push({ jid, texto: conteudo.text, id });
      return {
        key: { id, remoteJid: jid, fromMe: true },
        message: { extendedTextMessage: { text: conteudo.text } },
      };
    },
    emitir: (evento, dados) => {
      for (const h of ouvintes.get(evento) || []) h(dados);
    },
  };

  // Os handlers só são registrados depois que makeWASocket retorna, então o evento
  // de conexão precisa sair no próximo tick.
  setImmediate(() => {
    if (comportamentoConexao === 'abre') {
      sock.emitir('connection.update', { connection: 'open' });
    } else if (comportamentoConexao === 'fecha-antes') {
      // Boom de verdade: o whatsapp.js reconstrói o erro com `new Boom(...)`, e um objeto
      // solto viraria 500 (badSession) em vez do código que o teste quer exercitar.
      sock.emitir('connection.update', {
        connection: 'close',
        lastDisconnect: { error: new Boom('conexão perdida', { statusCode: 428 }) }, // connectionClosed
      });
    }
  });

  socketsCriados.push(sock);
  return sock;
}

// Estado novo a cada chamada, como o useMultiFileAuthState de verdade. Se devolvesse sempre
// o mesmo objeto, os embrulhos do whatsapp.js se empilhariam entre sessões e o teste
// mediria uma coisa que não acontece em produção.
function criarEstadoFalso() {
  return {
    creds: { me: { id: '5519999999999@s.whatsapp.net', name: 'Culto Bot' } },
    keys: {
      get: async (tipo, ids) => {
        const saida = {};
        for (const id of ids || []) saida[id] = armazenamento[tipo]?.[id];
        return saida;
      },
      // Grava devagar de propósito, para provar que o encerrarSessao espera drenar.
      set: async (dados) => {
        categoriasGravadas.push(...Object.keys(dados));
        for (const categoria of Object.keys(dados)) {
          armazenamento[categoria] = armazenamento[categoria] || {};
          for (const id of Object.keys(dados[categoria])) {
            // Valor falso significa apagar, igual ao useMultiFileAuthState de verdade.
            if (dados[categoria][id]) armazenamento[categoria][id] = dados[categoria][id];
            else delete armazenamento[categoria][id];
          }
        }
        gravacoesIniciadas++;
        await new Promise(r => setTimeout(r, 120));
        gravacoesConcluidas++;
      },
    },
  };
}

require.cache[CAMINHO_BAILEYS] = {
  id: CAMINHO_BAILEYS,
  filename: CAMINHO_BAILEYS,
  loaded: true,
  exports: {
    ...baileysReal,
    default: criarSocketFalso,
    useMultiFileAuthState: async () => ({ state: criarEstadoFalso(), saveCreds: async () => {} }),
    fetchLatestBaileysVersion: async () => {
      if (versaoPendurada) return new Promise(() => {});
      return { version: [2, 3000, 0] };
    },
  },
};

// Requerer DEPOIS do stub entrar no cache.
const { proto } = baileysReal;
const whatsapp = require('../whatsapp');
const mensagens = require('../mensagens-enviadas');

// ── Utilidades ───────────────────────────────────────────────────────────────
let falhas = 0;

function checar(descricao, condicao, detalhe = '') {
  console.log(`${condicao ? '  ✅' : '  ❌'} ${descricao}${detalhe ? ` ${detalhe}` : ''}`);
  if (!condicao) falhas++;
}

function reiniciar() {
  socketsCriados = [];
  comportamentoConexao = 'abre';
  gravacoesConcluidas = 0;
  gravacoesIniciadas = 0;
  categoriasGravadas = [];
  armazenamento = {};
  metadataQuebrado = false;
  queryQuebrado = false;
  envioPendurado = false;
  envioAtrasadoMs = 0;
  versaoPendurada = false;
  revisaoAoVivo = 'falha';
  delete process.env.WHATSAPP_WEB_VERSION;
}

const bytesDe = (m) => Buffer.from(proto.Message.encode(proto.Message.fromObject(m)).finish());

// Espera uma promessa com limite DO TESTE, e diz o que aconteceu com ela.
//
// Existe para os cenários de travamento não dependerem do prazo do código para terminar: sem
// isto, remover a correção não faz o teste ficar vermelho, faz ele PENDURAR — que é o mesmo
// sintoma do bug e o pior jeito de descobrir uma regressão.
function comLimiteDoTeste(promessa, ms) {
  return Promise.race([
    promessa.then(valor => ({ resolveu: valor }), erro => ({ rejeitou: erro })),
    new Promise(r => setTimeout(() => r({ travou: true }), ms)),
  ]);
}

// ── Cenários ─────────────────────────────────────────────────────────────────
async function main() {
  console.log(`\n═══ Correção do "Aguardando mensagem" ═══`);
  console.log(`    FORCAR_SESSOES=${FORCANDO ? '1 (recria sessões antes do envio)' : '0 (padrão)'}\n`);

  // 1: o histórico sobrevive ao processo (é o que atende reenvio de dias depois)
  {
    console.log('▶ histórico em disco: guarda e recupera o conteúdo idêntico');
    const original = { extendedTextMessage: { text: '🔴 *Transmissão ao vivo*\nhttps://youtu.be/abc' } };
    await mensagens.guardar('ID-PERSISTIDO', original);

    // Simula outra execução do bot: esquece a memória e lê do disco.
    mensagens.esquecerCache();
    const recuperada = await mensagens.buscar('ID-PERSISTIDO');

    checar('mensagem encontrada após reler o disco', !!recuperada);
    checar('conteúdo idêntico byte a byte', !!recuperada && bytesDe(original).equals(bytesDe(recuperada)));
    checar('id desconhecido devolve undefined', (await mensagens.buscar('NAO-EXISTE')) === undefined);
    checar('arquivo criado no AUTH_DIR', fs.existsSync(mensagens.ARQUIVO), `→ ${path.basename(mensagens.ARQUIVO)}`);
    console.log('');
  }

  // 2: a memória de distribuição de chave de grupo nunca mais é confiada
  {
    reiniciar();
    console.log('▶ chave de grupo: a memória de distribuição é ignorada em todo envio');
    const memoria = path.join(DIR_TEMP, 'sender-key-memory-120363351930219320@g.us.json');
    const marcaAntiga = path.join(DIR_TEMP, '.chaves-redistribuidas');
    const outroArquivo = path.join(DIR_TEMP, 'session-5519888@s.whatsapp.net.json');
    fs.writeFileSync(memoria, '{"aparelho1":true}');
    fs.writeFileSync(marcaAntiga, 'sobra da versão anterior');
    fs.writeFileSync(outroArquivo, '{"sessao":"intacta"}');

    // Mapa velho ainda no armazenamento, como se a limpeza de arquivos tivesse falhado
    // (volume só leitura, permissão, o que for). É o caso que a interceptação da LEITURA
    // cobre sozinha: mesmo com o mapa lá, nenhum aparelho pode ser tratado como atendido.
    armazenamento['sender-key-memory'] = {
      'grupo@g.us': Object.fromEntries(PARTICIPANTES.map(p => [p, true])),
    };

    await whatsapp.enviarMensagem('grupo@g.us', 'primeira mensagem da janela');
    const sock = socketsCriados[0];

    checar('memória de distribuição foi apagada do volume', !fs.existsSync(memoria));
    checar('marca da limpeza única também saiu', !fs.existsSync(marcaAntiga));
    checar('sessão de sinal NÃO foi tocada', fs.existsSync(outroArquivo));

    // O coração da segunda correção: a segunda mensagem da MESMA janela também precisa
    // redistribuir. Era exatamente aqui que a janela da noite de 02/08 saía sem chave.
    await whatsapp.enviarMensagem('grupo@g.us', 'segunda mensagem da janela');

    checar(
      'nenhum envio enxerga aparelho já marcado (todo envio redistribui)',
      sock.jaTinhamChave.length === 2 && sock.jaTinhamChave.every(n => n === 0),
      `→ [${sock.jaTinhamChave.join(', ')}]`
    );
    checar(
      'gravação de sender-key-memory é descartada',
      !categoriasGravadas.includes('sender-key-memory'),
      `→ gravou [${[...new Set(categoriasGravadas)].join(', ')}]`
    );
    checar('gravação de sessão de sinal continua passando', categoriasGravadas.includes('session'));

    // Medição do grupo, que roda com o sinalizador ligado ou desligado.
    checar(
      FORCANDO ? 'sessões recriadas em lote com force' : 'sessões NÃO são recriadas com o sinalizador desligado',
      FORCANDO
        ? sock.sessoesForcadas.length > 0 && sock.sessoesForcadas.every(l => l.force === true)
        : sock.sessoesForcadas.length === 0,
      `→ ${sock.sessoesForcadas.length} lote(s)`
    );
    checar(
      'a medição do grupo roda uma vez só por sessão',
      sock.sessoesForcadas.length <= 1,
      `→ ${sock.sessoesForcadas.length}`
    );

    await whatsapp.encerrarSessao();
    console.log('');
  }

  // 3: o filtro de ruído, que é a correção central
  {
    reiniciar();
    console.log('▶ filtro de ruído: só o grupo de avisos entra na fila');
    await whatsapp.enviarMensagem('grupo@g.us', 'link do culto');
    const filtrar = socketsCriados[0].opcoes.shouldIgnoreJid;

    checar('o Baileys recebeu um filtro', typeof filtrar === 'function');
    checar('o grupo de avisos NÃO é filtrado', filtrar('grupo@g.us') === false);
    checar('outro grupo é filtrado', filtrar('120363415107904841@g.us') === true);
    checar('status@broadcast é filtrado', filtrar('status@broadcast') === true);
    checar('conversa individual continua passando', filtrar('5519999@s.whatsapp.net') === false);
    checar('jid vazio não é filtrado', filtrar(undefined) === false);

    const resumo = await whatsapp.encerrarSessao();
    checar('os descartes vão para o resumo', resumo.nosIgnorados === 2, `→ ${resumo.nosIgnorados}`);
    console.log('');
  }

  // 4: sem grupo configurado o filtro precisa se desligar sozinho
  {
    reiniciar();
    console.log('▶ filtro sem grupo configurado: não pode descartar nada');
    const salvo = process.env.WHATSAPP_GROUP_NAME;
    delete process.env.WHATSAPP_GROUP_NAME;
    delete require.cache[require.resolve('../whatsapp')];
    const semGrupo = require('../whatsapp');

    await semGrupo.enviarMensagem('grupo@g.us', 'link do culto');
    const filtrar = socketsCriados[0].opcoes.shouldIgnoreJid;
    // Sem saber qual é o grupo de avisos, filtrar grupo descartaria os pedidos de reenvio
    // dele junto com o ruído. Preferir não filtrar nada é a falha segura.
    checar('nenhum grupo é filtrado', filtrar('120363415107904841@g.us') === false);
    checar('nem o grupo de avisos', filtrar('grupo@g.us') === false);
    await semGrupo.encerrarSessao();

    process.env.WHATSAPP_GROUP_NAME = salvo;
    delete require.cache[require.resolve('../whatsapp')];
    console.log('');
  }

  // 5: a sessão precisa se anunciar passiva, senão o celular do dono para de notificar
  {
    reiniciar();
    console.log('▶ notificação no celular: a sessão se anuncia passiva ao abrir');

    await whatsapp.conectar();
    const sock = socketsCriados[0];

    // No login o Baileys manda `<iq xmlns="passive"><active/></iq>` por conta própria, sem
    // consultar markOnlineOnConnect. Sem o iq inverso a conta fica com um aparelho vinculado
    // ativo durante a janela inteira, e o push para de chegar no celular do dono.
    const passivo = sock.iqs.find(no => no.attrs?.xmlns === 'passive');
    checar('mandou um iq de passive', !!passivo);
    checar(
      'como set endereçado ao servidor',
      passivo?.attrs?.type === 'set' && passivo?.attrs?.to === '@s.whatsapp.net',
      `→ type=${passivo?.attrs?.type} to=${passivo?.attrs?.to}`
    );
    // O filho é o que distingue a correção do bug: <active/> é justamente o que a biblioteca
    // já mandou, e repeti-lo aqui passaria no teste de xmlns sem consertar nada.
    checar(
      'com o filho <passive/>, e não <active/>',
      passivo?.content?.[0]?.tag === 'passive',
      `→ <${passivo?.content?.[0]?.tag}/>`
    );

    const resumo = await whatsapp.encerrarSessao();
    checar('o resumo registra a sessão como passiva', resumo?.sessaoPassiva === true);
    console.log('');
  }

  // 6: o anúncio que falha não pode segurar o link do culto
  {
    reiniciar();
    queryQuebrado = true;
    console.log('▶ anúncio de sessão passiva com falha: o link do culto sai mesmo assim');

    const id = await whatsapp.enviarMensagem('grupo@g.us', 'link do culto');
    checar('mensagem enviada apesar do iq ter falhado', !!id);
    // Com o reforço armado, a janela de reenvio dá tempo de novas tentativas: são "uma ou
    // mais", não exatamente uma.
    checar('e o iq chegou a ser tentado', socketsCriados[0].iqs.length >= 1, `→ ${socketsCriados[0].iqs.length} tentativa(s)`);

    const resumo = await whatsapp.encerrarSessao();
    checar('o resumo denuncia que a sessão NÃO ficou passiva', resumo?.sessaoPassiva === false);
    checar('e que nenhum anúncio valeu', resumo?.anunciosPassivos === 0, `→ ${resumo?.anunciosPassivos}`);
    console.log('');
  }

  // 7: o reforço do anúncio passivo conserta uma primeira tentativa que falhou
  {
    reiniciar();
    queryQuebrado = true;
    console.log('▶ reforço do anúncio passivo: a falha do login é consertada na volta seguinte');

    await whatsapp.conectar();
    const sock = socketsCriados[0];
    checar('a primeira tentativa foi feita (e falhou)', sock.iqs.length >= 1, `→ ${sock.iqs.length}`);

    // O servidor volta a responder. O reforço (PASSIVO_REANUNCIO_MS=150 no teste) precisa
    // anunciar de novo por conta própria, sem depender de conexão nova. Antes dele, a conta
    // passaria a janela INTEIRA como sessão ativa e o resumo só registraria o fato.
    queryQuebrado = false;
    const tentativasAntes = sock.iqs.length;
    await new Promise(r => setTimeout(r, 450));

    checar('o anúncio foi repetido sozinho', sock.iqs.length > tentativasAntes, `→ ${sock.iqs.length} tentativa(s)`);
    const resumo = await whatsapp.encerrarSessao();
    checar('o resumo registra a sessão como passiva', resumo?.sessaoPassiva === true);
    checar('com os anúncios que valeram contados', (resumo?.anunciosPassivos || 0) >= 1, `→ ${resumo?.anunciosPassivos}`);

    // Depois de fechar, o relógio do reforço precisa ter morrido junto: um intervalo órfão
    // ficaria consultando um socket encerrado até o fim do processo.
    const depoisDeFechar = sock.iqs.length;
    await new Promise(r => setTimeout(r, 350));
    checar('o reforço parou junto com a sessão', sock.iqs.length === depoisDeFechar, `→ ${sock.iqs.length}`);
    console.log('');
  }

  // 5: o preparo do grupo acontece na subida, não no meio do envio
  {
    reiniciar();
    console.log('▶ preparo na subida: mede o grupo antes da hora do envio, não durante');

    await whatsapp.conectar('grupo@g.us');
    const sock = socketsCriados[0];

    checar('conectou na subida', socketsCriados.length === 1);
    checar('mediu o grupo já na subida', sock.medicoes === 1, `→ ${sock.medicoes} medição(ões)`);
    checar('mediu antes de qualquer envio', sock.enviadas.length === 0);
    if (FORCANDO) {
      checar('recriou as sessões na subida', sock.sessoesForcadas.length === 1, `→ ${sock.sessoesForcadas.length} lote(s)`);
    }

    // O envio depois disso não pode repetir o preparo, senão o atraso volta para a hora errada.
    await whatsapp.enviarMensagem('grupo@g.us', 'link do culto');
    checar('o envio não repetiu a medição', sock.medicoes === 1, `→ ${sock.medicoes}`);
    checar(
      'o envio não repetiu a recriação de sessões',
      sock.sessoesForcadas.length === (FORCANDO ? 1 : 0),
      `→ ${sock.sessoesForcadas.length} lote(s)`
    );
    await whatsapp.encerrarSessao();
    console.log('');
  }

  // 4: preparo quebrado não pode segurar o link do culto
  {
    reiniciar();
    metadataQuebrado = true;
    console.log('▶ preparo com falha: o link do culto sai mesmo assim');

    await whatsapp.conectar('grupo@g.us');
    const id = await whatsapp.enviarMensagem('grupo@g.us', 'link do culto');

    checar('mensagem enviada apesar do preparo ter falhado', !!id);
    checar('mensagem foi para o histórico', !!(await mensagens.buscar(id)));
    checar('nenhuma sessão foi forçada, já que nem a lista saiu', socketsCriados[0].sessoesForcadas.length === 0);
    await whatsapp.encerrarSessao();
    console.log('');
  }

  // 5: envio guarda no histórico, mantém a conexão e o getMessage sabe responder
  {
    reiniciar();
    console.log('▶ envio: guarda no histórico e o socket sabe atender o pedido de reenvio');
    const id = await whatsapp.enviarMensagem('grupo@g.us', 'link do culto');
    const sock = socketsCriados[0];

    checar('um único socket criado', socketsCriados.length === 1);
    checar('mensagem realmente enviada', sock.enviadas.length === 1 && sock.enviadas[0].texto === 'link do culto');
    checar('conexão NÃO foi encerrada após o envio', sock.encerrado === false);

    // Este é o coração da primeira correção: sem getMessage o Baileys devolve undefined.
    const paraReenvio = await sock.opcoes.getMessage({ id, remoteJid: 'grupo@g.us', fromMe: true });
    checar('getMessage do socket devolve a mensagem para reenvio', !!paraReenvio);
    checar(
      'conteúdo do reenvio bate com o que foi enviado',
      !!paraReenvio && bytesDe({ extendedTextMessage: { text: 'link do culto' } }).equals(bytesDe(paraReenvio))
    );

    const desconhecida = await sock.opcoes.getMessage({ id: 'ID-QUE-NAO-EXISTE' });
    checar('getMessage devolve undefined para id desconhecido', desconhecida === undefined);
    console.log('');
  }

  // 4: encerramento segura a conexão pela janela de reenvio antes de fechar
  {
    console.log('▶ encerramento: segura a conexão durante a janela de reenvio');
    const sock = socketsCriados[0];
    const inicio = Date.now();
    const resumo = await whatsapp.encerrarSessao();
    const decorrido = Date.now() - inicio;

    checar('esperou o piso da janela (1000ms)', decorrido >= 1000, `→ ${decorrido}ms`);
    checar('conexão encerrada só no fim', sock.encerrado === true);
    checar(
      'houve gravação de estado de sinal para drenar',
      gravacoesIniciadas > 0,
      `→ ${gravacoesIniciadas} gravação(ões)`
    );
    checar(
      'todas as gravações terminaram antes de sair',
      gravacoesConcluidas === gravacoesIniciadas,
      `→ ${gravacoesConcluidas}/${gravacoesIniciadas}`
    );
    checar('encerrar de novo não quebra', await whatsapp.encerrarSessao().then(() => true).catch(() => false));

    // O resumo é o que substitui os logs perdidos do domingo.
    checar('resumo da janela devolvido', !!resumo && Array.isArray(resumo.envios) && resumo.envios.length === 1);
    checar('resumo registra o grupo medido', !!resumo?.grupo && resumo.grupo.participantes === PARTICIPANTES.length);
    checar('resumo gravado em disco', fs.readdirSync(process.env.DIAG_DIR).some(a => a.startsWith('resumo-')));
    checar(
      'resumo desta sessão já estava no disco antes de fechar o socket',
      sock.resumoNoEnd?.envios?.[0]?.id === sock.enviadas[0].id,
      `→ resumo tinha ${sock.resumoNoEnd?.envios?.[0]?.id || 'nada'}, sessão enviou ${sock.enviadas[0].id}`
    );
    console.log('');
  }

  // 5: a janela se estende enquanto houver pedidos de reenvio chegando
  {
    reiniciar();
    console.log('▶ janela elástica: continua aberta enquanto chegam pedidos de reenvio');
    const id = await whatsapp.enviarMensagem('grupo@g.us', 'link do culto');
    const sock = socketsCriados[0];

    // Pedido chegando quase no fim do piso (1000ms). Com a quietude de 600ms, o fechamento
    // tem que ser empurrado para depois de 900+600=1500ms. Uma espera de relógio fixo pararia
    // em 1000ms, então o limiar de 1300ms separa os dois comportamentos com folga dos dois lados.
    //
    // O pedido chega como receipt de retry no ws, pedindo uma mensagem que NÃO está no
    // histórico. Este é o caso dominante em produção (no culto de 09/08: 388 pedidos, 1
    // atendível) e era exatamente o que não esticava a janela: o sinal antigo ficava dentro
    // do getMessage, que só dispara quando a mensagem é achada.
    setTimeout(() => {
      sock.ws.emit('CB:receipt', { attrs: { type: 'retry', id: 'MSG-ANTIGA-FORA-DO-HISTORICO', from: 'pessoa1@lid' } });
    }, 900);

    const inicio = Date.now();
    const resumo = await whatsapp.encerrarSessao();
    const decorrido = Date.now() - inicio;

    checar('esperou além do piso por causa do pedido', decorrido > 1300, `→ ${decorrido}ms`);
    checar('respeitou o teto', decorrido < 5000, `→ ${decorrido}ms`);
    checar('o pedido ficou registrado no resumo', resumo?.retriesRecebidos?.total === 1);
    checar(
      'com quem pediu e o id pedido',
      resumo?.retriesRecebidos?.pedidos?.[0]?.de === 'pessoa1@lid'
        && resumo?.retriesRecebidos?.pedidos?.[0]?.id === 'MSG-ANTIGA-FORA-DO-HISTORICO'
    );
    checar('receipt comum não conta como atividade', (() => {
      // Um receipt de leitura não pode esticar a janela nem entrar no registro.
      sock.ws.emit('CB:receipt', { attrs: { type: 'read', id: 'QUALQUER', from: 'pessoa2@lid' } });
      return resumo.retriesRecebidos.total === 1;
    })());
    console.log('');
  }

  // 6: sem nada enviado não faz sentido segurar a conexão
  {
    reiniciar();
    console.log('▶ sessão sem nenhum envio: encerra na hora, sem segurar a janela');
    const grupos = await whatsapp.listarTodosChats();
    checar('listou os grupos pela sessão compartilhada', grupos.length === 1 && grupos[0].nome === 'Avisos');

    const inicio = Date.now();
    await whatsapp.encerrarSessao();
    const decorrido = Date.now() - inicio;

    checar('não esperou a janela de reenvio', decorrido < 300, `→ ${decorrido}ms`);
    checar('conexão encerrada', socketsCriados[0].encerrado === true);
    console.log('');
  }

  // 7: queda antes de abrir precisa virar erro, não sucesso silencioso
  {
    reiniciar();
    comportamentoConexao = 'fecha-antes';
    console.log('▶ conexão que cai antes de abrir: precisa falhar, não fingir sucesso');

    let erro = null;
    try {
      await whatsapp.enviarMensagem('grupo@g.us', 'mensagem que não deve sair');
    } catch (err) {
      erro = err;
    }

    checar('enviarMensagem rejeitou', erro !== null, erro ? `→ "${erro.message}"` : '');
    checar('nenhuma mensagem foi enviada', socketsCriados.every(s => s.enviadas.length === 0));
    checar(
      'o erro nomeia o código real da desconexão',
      !!erro && erro.message.includes('connectionClosed'),
      erro ? `→ "${erro.message}"` : ''
    );

    // O conectar() da subida não pode derrubar o processo quando a rede está ruim.
    checar('conectar() devolve false em vez de lançar', (await whatsapp.conectar()) === false);
    console.log('');
  }

  // 8: reconecta na próxima chamada depois de uma queda
  {
    reiniciar();
    console.log('▶ recuperação: depois da queda, o envio seguinte abre uma conexão nova');
    const id = await whatsapp.enviarMensagem('grupo@g.us', 'segunda tentativa');
    checar('mensagem enviada na conexão nova', !!id && socketsCriados.length === 1);
    checar('mensagem foi para o histórico', !!(await mensagens.buscar(id)));
    await whatsapp.encerrarSessao();
    console.log('');
  }

  // 9: sessão reaproveitada entre o aviso de atraso e o link
  {
    reiniciar();
    console.log('▶ duas mensagens na mesma janela reaproveitam uma única conexão');
    const idAviso = await whatsapp.enviarMensagem('grupo@g.us', 'aviso de atraso');
    const idLink = await whatsapp.enviarMensagem('grupo@g.us', 'link do culto');

    checar('um socket só para as duas mensagens', socketsCriados.length === 1, `→ ${socketsCriados.length}`);
    checar('as duas mensagens saíram', socketsCriados[0].enviadas.length === 2);
    checar('as duas estão no histórico', !!(await mensagens.buscar(idAviso)) && !!(await mensagens.buscar(idLink)));
    await whatsapp.encerrarSessao();
    console.log('');
  }

  // 10: SIGTERM no meio da janela de reenvio corta a espera, mas não pula o fechamento
  {
    reiniciar();
    console.log('▶ SIGTERM na janela de reenvio: corta a espera sem pular o fechamento');
    await whatsapp.enviarMensagem('grupo@g.us', 'link do culto');
    const sock = socketsCriados[0];

    const inicio = Date.now();
    const desligamentoNormal = whatsapp.encerrarSessao();          // piso de 1000ms
    await new Promise(r => setTimeout(r, 40));
    const sigterm = whatsapp.encerrarSessao({ graca: 0 });         // o Fly mandando parar
    await Promise.all([desligamentoNormal, sigterm]);
    const decorrido = Date.now() - inicio;

    // Com o corte fica em ~200ms (40 do corte, 60 do end, 120 da drenagem). Sem o corte
    // seriam os 1000ms do piso mais os mesmos 180ms. O limiar de 600ms fica no meio.
    checar('a espera de reenvio foi cortada', decorrido < 600, `→ ${decorrido}ms`);
    checar('mas o socket foi mesmo fechado', sock.encerrado === true);
    checar(
      'e as gravações terminaram antes de sair',
      gravacoesIniciadas > 0 && gravacoesConcluidas === gravacoesIniciadas,
      `→ ${gravacoesConcluidas}/${gravacoesIniciadas}`
    );
    console.log('');
  }

  // 11: SIGTERM com reenvios chegando precisa respeitar o teto curto
  {
    reiniciar();
    console.log('▶ SIGTERM com reenvios chegando: respeita o teto curto, não o do envio normal');
    const id = await whatsapp.enviarMensagem('grupo@g.us', 'link do culto');
    const sock = socketsCriados[0];

    // Atividade constante: é o cenário real depois do filtro de ruído, em que os pedidos de
    // reenvio finalmente chegam. Antes da correção o teto do SIGTERM era o do envio normal
    // (RETRY_GRACE_MAX_MS), e como a saída do laço exige silêncio, ele não saía: o processo
    // passava do kill_timeout do Fly e levava SIGKILL com gravações em voo.
    const pulso = setInterval(() => {
      sock.opcoes.getMessage({ id, remoteJid: 'grupo@g.us', fromMe: true });
    }, 30);

    const inicio = Date.now();
    // Piso e teto curtos, como o index.js faz ao tratar o sinal.
    await whatsapp.encerrarSessao({ graca: 200, teto: 200 });
    const decorrido = Date.now() - inicio;
    clearInterval(pulso);

    // Sem a correção isso ia até RETRY_GRACE_MAX_MS (5000 no teste), porque a atividade
    // nunca deixava a quietude ser satisfeita.
    checar('encerrou dentro do teto curto', decorrido < 1200, `→ ${decorrido}ms`);
    checar('socket fechado mesmo assim', sock.encerrado === true);
    checar(
      'gravações drenadas antes de sair',
      gravacoesIniciadas > 0 && gravacoesConcluidas === gravacoesIniciadas,
      `→ ${gravacoesConcluidas}/${gravacoesIniciadas}`
    );
    console.log('');
  }

  // ── O travamento silencioso do domingo 16/08 ───────────────────────────────
  // Nos três cenários abaixo, o comportamento certo é sempre o mesmo: virar erro depressa.
  // Quem chama é o laço do scheduler, que só agenda a tentativa seguinte quando esta volta —
  // um await que nunca volta não atrasa um envio, congela a janela inteira em silêncio.

  // 12: envio pendurado precisa virar erro, e não segurar a janela para sempre
  {
    reiniciar();
    console.log('▶ envio pendurado: o prazo transforma travamento em erro, que o laço retenta');
    envioPendurado = true;

    const inicio = Date.now();
    const r = await comLimiteDoTeste(whatsapp.enviarMensagem('grupo@g.us', 'link do culto'), 3000);
    const decorrido = Date.now() - inicio;

    checar('o envio não pendurou a janela', !r.travou);
    checar('e virou erro, que o laço sabe tratar', !!r.rejeitou, `→ ${r.rejeitou?.message || 'não rejeitou'}`);
    checar('dentro do prazo', decorrido < 1500, `→ ${decorrido}ms`);

    // A tentativa seguinte, com o servidor de volta, precisa conseguir enviar: o prazo não
    // pode ter deixado a sessão num estado que impeça o próximo envio.
    envioPendurado = false;
    const seguinte = await comLimiteDoTeste(whatsapp.enviarMensagem('grupo@g.us', 'link do culto'), 3000);
    checar('a tentativa seguinte enviou normalmente', !!seguinte.resolveu, `→ ${seguinte.resolveu || seguinte.rejeitou?.message}`);
    await whatsapp.encerrarSessao();
    console.log('');
  }

  // 12b: envio que estoura o prazo mas COMPLETA depois: a conclusão tardia fica registrada,
  // que é o que o laço do scheduler consulta antes de reenviar (sem isto, estouro seguido de
  // conclusão era o único jeito de duplicar o link sem nenhum restart)
  {
    reiniciar();
    console.log('▶ envio que estoura o prazo e completa depois: conclusão tardia registrada');
    envioAtrasadoMs = 900; // acima dos 600ms de ENVIO_TIMEOUT_MS do teste

    const inicio = Date.now();
    const r = await comLimiteDoTeste(whatsapp.enviarMensagem('grupo@g.us', 'link do culto'), 3000);

    checar('o chamador viu erro no prazo', !!r.rejeitou, `→ ${r.rejeitou?.message || 'não rejeitou'}`);
    checar(
      'sem registro tardio enquanto o envio não completa',
      whatsapp.enviosConcluidosTardiamente('grupo@g.us', inicio).length === 0
    );

    // Deixa o envio de baixo completar.
    await new Promise(resolver => setTimeout(resolver, 700));
    const tardios = whatsapp.enviosConcluidosTardiamente('grupo@g.us', inicio);
    checar('a conclusão tardia foi registrada', tardios.length === 1, `→ ${tardios.length}`);
    checar('com o texto original, que distingue link de aviso', tardios[0]?.texto === 'link do culto');
    checar('e com o id devolvido pelo envio', /^MSGFALSA/.test(tardios[0]?.id || ''), `→ ${tardios[0]?.id}`);

    await whatsapp.encerrarSessao();
    console.log('');
  }

  // 13: a busca da versão do WhatsApp Web não pode pendurar a conexão
  {
    reiniciar();
    console.log('▶ versão do WhatsApp Web pendurada: conecta com a versão embutida, sem travar');
    versaoPendurada = true;

    const inicio = Date.now();
    const r = await comLimiteDoTeste(whatsapp.enviarMensagem('grupo@g.us', 'link do culto'), 3000);
    const decorrido = Date.now() - inicio;

    checar('o link saiu mesmo assim', !!r.resolveu, `→ ${r.resolveu || r.rejeitou?.message || 'travou'}`);
    checar('sem esperar a busca da versão', decorrido < 1500, `→ ${decorrido}ms`);
    await whatsapp.encerrarSessao();
    console.log('');
  }

  // 13b: a versão anunciada vem do WhatsApp ao vivo, não da constante do Baileys (06/12/2026)
  {
    reiniciar();
    console.log('▶ versão do WhatsApp Web: ao vivo > Baileys, e WHATSAPP_WEB_VERSION vence as duas');

    revisaoAoVivo = 'self.__swData=JSON.parse("{\\"client_revision\\":1031234567,\\"x\\":1}")';
    await whatsapp.enviarMensagem('grupo@g.us', 'link do culto');
    checar('usa a revisão ao vivo do web.whatsapp.com', socketsCriados[0]?.opcoes.version?.join('.') === '2.3000.1031234567', `→ ${socketsCriados[0]?.opcoes.version}`);
    await whatsapp.encerrarSessao();

    reiniciar();
    revisaoAoVivo = 'http400';
    await whatsapp.enviarMensagem('grupo@g.us', 'link do culto');
    checar('HTTP 400 do web.whatsapp.com cai para a do Baileys', socketsCriados[0]?.opcoes.version?.join('.') === '2.3000.0', `→ ${socketsCriados[0]?.opcoes.version}`);
    await whatsapp.encerrarSessao();

    reiniciar();
    revisaoAoVivo = 'service worker sem a revisão';
    await whatsapp.enviarMensagem('grupo@g.us', 'link do culto');
    checar('sem revisão no arquivo, cai para a do Baileys', socketsCriados[0]?.opcoes.version?.join('.') === '2.3000.0', `→ ${socketsCriados[0]?.opcoes.version}`);
    await whatsapp.encerrarSessao();

    reiniciar();
    revisaoAoVivo = 'self.__swData={"client_revision":1031234567}';
    process.env.WHATSAPP_WEB_VERSION = '2.3000.1099999999';
    await whatsapp.enviarMensagem('grupo@g.us', 'link do culto');
    checar('WHATSAPP_WEB_VERSION vence a revisão ao vivo', socketsCriados[0]?.opcoes.version?.join('.') === '2.3000.1099999999', `→ ${socketsCriados[0]?.opcoes.version}`);
    await whatsapp.encerrarSessao();

    reiniciar();
    revisaoAoVivo = 'self.__swData={"client_revision":1031234567}';
    process.env.WHATSAPP_WEB_VERSION = '2.3000';
    await whatsapp.enviarMensagem('grupo@g.us', 'link do culto');
    checar('WHATSAPP_WEB_VERSION malformada é ignorada', socketsCriados[0]?.opcoes.version?.join('.') === '2.3000.1031234567', `→ ${socketsCriados[0]?.opcoes.version}`);
    await whatsapp.encerrarSessao();

    reiniciar();
    console.log('▶ revisão ao vivo E versão do Baileys penduradas: conecta assim mesmo, sem travar');
    revisaoAoVivo = 'pendura';
    versaoPendurada = true;
    const inicio = Date.now();
    const r = await comLimiteDoTeste(whatsapp.enviarMensagem('grupo@g.us', 'link do culto'), 3000);
    const decorrido = Date.now() - inicio;
    checar('o link saiu mesmo assim', !!r.resolveu, `→ ${r.resolveu || r.rejeitou?.message || 'travou'}`);
    checar('sem esperar além dos dois prazos', decorrido < 1500, `→ ${decorrido}ms`);
    await whatsapp.encerrarSessao();
    console.log('');
  }

  // 14: dois pedidos ao mesmo tempo não podem abrir dois sockets para a mesma conta
  {
    reiniciar();
    console.log('▶ conexão da subida ainda em curso quando o envio chega: um socket, não dois');

    // O index.js não espera mais o conectar da subida terminar, justamente para uma conexão
    // lenta não impedir a janela de acontecer. Isso põe os dois caminhos em paralelo.
    const [, id] = await Promise.all([
      whatsapp.conectar('grupo@g.us'),
      whatsapp.enviarMensagem('grupo@g.us', 'link do culto'),
    ]);

    checar('abriu um socket só', socketsCriados.length === 1, `→ ${socketsCriados.length}`);
    checar('e o link saiu', !!id, `→ ${id}`);
    await whatsapp.encerrarSessao();
    console.log('');
  }

  // 15: encerrar sem sessão viva precisa deixar evidência no volume
  {
    reiniciar();
    console.log('▶ encerramento sem sessão: grava resumo em vez de sair calado');

    // Exatamente o estado do domingo 16/08 às 19h09: o socket da subida caiu, nada foi
    // enviado, e `sessao` já era nula quando o SIGTERM chegou. O processo saiu em 677ms sem
    // gravar resumo, e a janela mais interessante do dia foi a única sem evidência nenhuma.
    const arquivo = path.join(process.env.DIAG_DIR, `resumo-${require('../diagnostico').CARIMBO_EXECUCAO}.json`);
    fs.rmSync(arquivo, { force: true });

    await whatsapp.encerrarSessao();

    checar('resumo gravado mesmo sem sessão', fs.existsSync(arquivo));
    const resumo = fs.existsSync(arquivo) ? JSON.parse(fs.readFileSync(arquivo, 'utf-8')) : {};
    checar('e ele diz que não houve sessão', resumo.semSessao === true, `→ ${resumo.semSessao}`);
    console.log('');
  }

  // ── Resultado ──────────────────────────────────────────────────────────────
  fs.rmSync(DIR_TEMP, { recursive: true, force: true });

  console.log('═══════════════════════════════════');
  if (falhas === 0) {
    console.log('✅ Todos os cenários passaram.\n');
    process.exit(0);
  }
  console.log(`❌ ${falhas} verificação(ões) falharam.\n`);
  process.exit(1);
}

main().catch(err => {
  fs.rmSync(DIR_TEMP, { recursive: true, force: true });
  console.error('Erro na simulação:', err);
  process.exit(1);
});
