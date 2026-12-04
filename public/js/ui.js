// Peças de interface usadas em várias páginas: mostrar senha, menu da conta, janelas.
import { api, goHome } from './api.js';
import { $, $$ } from './util.js';

export function passwordToggles(root = document) {
  $$('.ver-senha', root).forEach((button) => {
    button.addEventListener('click', () => {
      const input = button.parentElement.querySelector('input');
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      button.setAttribute('aria-pressed', String(show));
      button.setAttribute('aria-label', show ? 'Esconder senha' : 'Mostrar senha');
      button.querySelector('use').setAttribute('href', `img/icons.svg#${show ? 'i-eyeoff' : 'i-eye'}`);
    });
  });
}

export async function logout() {
  await api('/api/logout', { method: 'POST' }).catch(() => {});
  goHome();
}

// Menu da conta no cabeçalho: trocar senha, sair de todos os aparelhos, sair.
export function accountMenu() {
  const toggle = $('#menuBt');
  const list = $('#menuLista');
  const close = () => { list.hidden = true; toggle.setAttribute('aria-expanded', 'false'); };
  toggle.addEventListener('click', (event) => {
    event.stopPropagation();
    list.hidden = !list.hidden;
    toggle.setAttribute('aria-expanded', String(!list.hidden));
  });
  document.addEventListener('click', (event) => { if (!list.contains(event.target)) close(); });
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') close(); });
  $('#mSenha').addEventListener('click', () => { location.href = '/senha.html?voluntario=1'; });
  $('#mTodos').addEventListener('click', async () => {
    if (!window.confirm('Encerrar a sessão em todos os aparelhos, inclusive neste?')) return;
    await api('/api/account/logout-all', { method: 'POST' }).catch(() => {});
    goHome();
  });
  $('#mSair').addEventListener('click', logout);
}

// Encerra a sessão no navegador depois de um tempo sem uso (o servidor também encerra).
// Encerra a sessão após `minutes` sem uso, com aviso 1 minuto antes.
// A última atividade é compartilhada entre as abas abertas do portal, e enquanto a pessoa usa a tela
// o servidor é avisado de minuto em minuto (ele também encerra a sessão por conta própria).
const ACT_KEY = 'portal-ultima-atividade';
export function idleLogout(minutes) {
  const limit = minutes * 60 * 1000;
  const warnAt = limit - 60 * 1000;
  let local = Date.now();
  let lastPing = Date.now();
  let leaving = false;

  const read = () => {
    try { return Math.max(local, Number(localStorage.getItem(ACT_KEY)) || 0); } catch { return local; }
  };
  const banner = document.createElement('div');
  banner.className = 'aviso-sessao';
  banner.setAttribute('role', 'alertdialog');
  banner.setAttribute('aria-live', 'assertive');
  banner.hidden = true;
  banner.innerHTML = '<p><strong>Sua sessão vai ser encerrada</strong> por falta de uso em <span></span> segundos.</p>'
    + '<button type="button" class="btn btn-sm">Continuar conectado</button>';
  document.body.append(banner);

  const touch = () => {
    if (leaving) return;
    local = Date.now();
    try { localStorage.setItem(ACT_KEY, String(local)); } catch { /* sem armazenamento: vale só esta aba */ }
    banner.hidden = true;
    if (local - lastPing > 60 * 1000) {
      lastPing = local;
      api('/api/me').catch((error) => { if (error.status === 401) expire(); });
    }
  };
  const expire = async () => {
    if (leaving) return;
    leaving = true;
    await api('/api/logout', { method: 'POST' }).catch(() => {});
    location.replace('/index.html?saiu=inatividade');
  };
  const check = () => {
    const idle = Date.now() - read();
    if (idle >= limit) return expire();
    if (idle >= warnAt) {
      banner.hidden = false;
      banner.querySelector('span').textContent = String(Math.max(0, Math.ceil((limit - idle) / 1000)));
    } else {
      banner.hidden = true;
    }
    return undefined;
  };

  banner.querySelector('button').addEventListener('click', touch);
  ['click', 'keydown', 'scroll', 'pointerdown', 'touchstart'].forEach((e) => window.addEventListener(e, touch, { passive: true }));
  window.addEventListener('pointermove', () => { if (banner.hidden) touch(); }, { passive: true });
  // Volta à aba ou o computador acorda: confere na hora (os timers ficam lentos em abas paradas).
  document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
  window.addEventListener('focus', check);
  touch();
  setInterval(check, 1000);
}

export function showMsg(target, text, kind = 'erro') {
  target.textContent = text;
  target.className = `aviso ${kind}`;
  target.hidden = !text;
}

export function openDialog(dialog) {
  dialog.showModal();
  dialog.querySelector('[autofocus], input:not([type=hidden]):not([hidden]), button')?.focus();
}
