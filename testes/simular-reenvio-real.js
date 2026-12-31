/**
 * O reenvio com o Baileys DE VERDADE, contra um servidor local no lugar do WhatsApp.
 *
 * As outras suítes trocam o Baileys por um dublê, então nenhuma delas enxerga o que a
 * biblioteca faz ao atender um pedido de reenvio. Foi onde morou o bug de 30/12/2026: a
 * 7.0.0-rc11, quando o pedido vinha do CELULAR PRINCIPAL de alguém (aparelho 0), mandava a
 * mensagem de novo para o grupo INTEIRO. Um aviso de atraso das 20:03 reapareceu para o grupo
 * às 20:31, 21:59 e 07:01 do dia seguinte. Corrigido na 7.3.0 da biblioteca.
 *
 * Este teste existe para nenhuma troca de versão trazer isso de volta em silêncio.
 *
 * Uso: node testes/simular-reenvio-real.js
 * (BAILEYS_DIR aponta para outra instalação da biblioteca, para comparar versões.)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const DIR = process.env.BAILEYS_DIR || path.join(__dirname, '..', 'node_modules', '@whiskeysockets', 'baileys');
const {
  default: makeWASocket, useMultiFileAuthState, decodeBinaryNode, getBinaryNodeChild,
  Curve, signedKeyPair, encodeBigEndian,
} = require(DIR);
const { WebSocketServer } = require(require.resolve('ws', { paths: [DIR] }));

const GRUPO = '120363000000000000@g.us';
const EU = '5519999999999@s.whatsapp.net';
const EU_LID = '1000000000001@lid';
const CELULAR = '1000000000002@lid';      // aparelho principal: jid sem ":n"
const COMPUTADOR = '1000000000002:7@lid'; // aparelho vinculado
const OUTRO = '1000000000003@lid';
const ID = '3EB0AVISODEATRASO';

let falhas = 0;
function checar(descricao, condicao, detalhe = '') {
  console.log(`${condicao ? '  ✅' : '  ❌'} ${descricao}${detalhe ? ` ${detalhe}` : ''}`);
  if (!condicao) falhas++;
}
const esperar = (ms) => new Promise(r => setTimeout(r, ms));
const mudo = { level: 'silent', child: () => mudo };
for (const n of ['trace', 'debug', 'info', 'warn', 'error', 'fatal']) {
  mudo[n] = (...a) => { if (process.env.VERBOSO) console.log(n, ...a); };
}

// O que o WhatsApp responderia às consultas que a biblioteca faz no caminho do reenvio.
function responder(no) {
  const filho = no.content?.[0]?.tag;
  const ok = (content) => ({ tag: 'iq', attrs: { id: no.attrs.id, type: 'result' }, content });
  if (no.attrs.xmlns === 'w:g2') {
    return ok([{
      tag: 'group',
      attrs: { id: GRUPO.split('@')[0], subject: 'Avisos', creation: '1', s_t: '1', addressing_mode: 'lid' },
      content: [EU_LID, CELULAR, OUTRO].map(jid => ({ tag: 'participant', attrs: { jid } })),
    }]);
  }
  if (filho === 'usync') {
    const aparelho = [{ tag: 'devices', attrs: {}, content: [{ tag: 'device-list', attrs: {}, content: [{ tag: 'device', attrs: { id: '0' } }] }] }];
    return ok([{ tag: 'usync', attrs: {}, content: [{ tag: 'list', attrs: {}, content: [CELULAR, OUTRO].map(jid => ({ tag: 'user', attrs: { jid }, content: aparelho })) }] }]);
  }
  return ok([{ tag: 'list', attrs: {}, content: [] }]);
}

function pedidoDeReenvio(quem) {
  const identidade = Curve.generateKeyPair();
  const assinada = signedKeyPair(identidade, 1);
  const avulsa = Curve.generateKeyPair();
  const no = (tag, content) => ({ tag, attrs: {}, content });
  return {
    tag: 'receipt',
    attrs: { from: GRUPO, participant: quem, id: ID, type: 'retry', t: '1767135000' },
    content: [
      { tag: 'retry', attrs: { count: '1', id: ID, t: '1767135000', v: '1' } },
      no('registration', encodeBigEndian(1234)),
      no('keys', [
        no('type', Buffer.from([5])),
        no('identity', Buffer.from(identidade.public)),
        no('key', [no('id', encodeBigEndian(9, 3)), no('value', Buffer.from(avulsa.public))]),
        no('skey', [
          no('id', encodeBigEndian(1, 3)),
          no('value', Buffer.from(assinada.keyPair.public)),
          no('signature', Buffer.from(assinada.signature)),
        ]),
      ]),
    ],
  };
}

async function reenviosPara(quem) {
  const servidor = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise(r => servidor.once('listening', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'culto-reenvio-real-'));
  const { state } = await useMultiFileAuthState(dir);
  state.creds.me = { id: EU.replace('@', ':3@'), lid: EU_LID.replace('@', ':3@'), name: 'Culto Bot' };

  const sock = makeWASocket({
    auth: state, logger: mudo, version: [2, 3000, 1],
    waWebSocketUrl: `ws://127.0.0.1:${servidor.address().port}`,
    // Como em produção depois do restart: a mensagem vem do histórico em disco.
    getMessage: async (chave) => (chave.id === ID ? { conversation: 'aviso de atraso' } : undefined),
  });
  sock.ev.on('connection.update', () => {});
  await new Promise(r => sock.ws.once('open', r));
  await esperar(100); // o hello do login sai aqui e fica sem resposta; não interessa ao teste

  // Sem login não há criptografia de transporte: cada quadro é 3 bytes de tamanho + o nó.
  const mensagens = [];
  const cru = sock.ws.socket; // a biblioteca guarda o ws.send na criação; trocar o de fora não pega
  const enviarOriginal = cru.send.bind(cru);
  cru.send = (dados, cb) => {
    (async () => {
      const no = await decodeBinaryNode(Buffer.from(dados).subarray(3));
      if (no.tag === 'message') mensagens.push(no);
      if (no.tag === 'iq') sock.ws.emit(`TAG:${no.attrs.id}`, responder(no));
    })().catch(err => { console.error('  quadro não decodificado:', err.message); falhas++; });
    return enviarOriginal(dados, cb);
  };

  sock.ws.emit('CB:receipt', pedidoDeReenvio(quem));
  const limite = Date.now() + 5000;
  while (mensagens.length === 0 && Date.now() < limite) await esperar(25);
  await esperar(150); // para um segundo envio indevido também aparecer

  await Promise.resolve(sock.end(undefined)).catch(() => {});
  for (const c of servidor.clients) c.terminate();
  servidor.close();
  fs.rmSync(dir, { recursive: true, force: true });
  return mensagens;
}

(async () => {
  for (const [nome, quem] of [['celular principal', CELULAR], ['aparelho vinculado', COMPUTADOR]]) {
    console.log(`▶ pedido de reenvio vindo do ${nome}`);
    const saiu = await reenviosPara(quem);
    const no = saiu[0];
    checar('a pessoa é atendida, com um reenvio só', saiu.length === 1, `→ ${saiu.length}`);
    checar('com o id da mensagem original', no?.attrs.id === ID);
    checar('endereçado só ao aparelho que pediu', no?.attrs.participant === quem, `→ ${no ? no.attrs.participant || 'GRUPO INTEIRO' : 'nada saiu'}`);
    const chaveDeGrupo = no?.content?.some?.(c => c.tag === 'enc' && c.attrs.type === 'skmsg');
    checar('sem redistribuir para o grupo', !!no && !chaveDeGrupo && !getBinaryNodeChild(no, 'participants'));
    console.log('');
  }
  console.log('═══════════════════════════════════');
  console.log(falhas === 0 ? '✅ Todos os cenários passaram.' : `❌ ${falhas} verificação(ões) falharam.`);
  process.exit(falhas === 0 ? 0 : 1);
})().catch(err => { console.error('Erro no teste:', err); process.exit(1); });
