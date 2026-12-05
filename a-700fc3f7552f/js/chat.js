// Чат «Ask AI»: вопрос о данных на странице (можно со скриншотом) → ответ Claude.
// Страница отправляет переписку посреднику (deploy/chat-worker), он вызывает Claude API со своим ключом.
// Цифры Claude берёт инструментом dashboard_api: его выполняет сама страница через тот же api(), что и
// графики, поэтому данные не уходят никуда, кроме ответа на конкретный вопрос.
// Текст ответа вставляется только через textContent / renderMarkdown (без innerHTML).

const MAX_ROUNDS = 8; // шагов «Claude → инструмент → Claude» на один вопрос
const MAX_TOOL_CHARS = 25_000; // длинные ответы дашборда обрезаются
const MAX_IMAGES = 4; // за весь чат (ограничение посредника)
const MAX_MESSAGES = 50; // дальше — новый чат (посредник принимает до 60)
const IMAGE_SIDE = 1568; // длинная сторона скриншота, px: больше Claude всё равно уменьшает
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const SUGGESTIONS = [
  'Summarize this tab in 3 bullet points',
  'What changed most versus the previous period, and why?',
  'Which campaigns have the weakest ROAS?',
];

const $ = (id) => document.getElementById(id);

const ERRORS = {
  unauthorized: 'The chat key is out of date. Reload the page and try again.',
  origin: 'The chat works only on the dashboard page.',
  monthly_limit: 'The monthly AI budget is used up. The chat will be available again next month.',
  daily_limit: 'Today’s AI budget is used up. Try again tomorrow.',
  bad_request: 'The request was rejected',
};

export function truncateResult(value) {
  const s = JSON.stringify(value ?? null);
  return s.length > MAX_TOOL_CHARS ? `${s.slice(0, MAX_TOOL_CHARS)}… [cut: ${s.length} chars total, narrow the period or filters]` : s;
}

// Поток SSE посредника → события по одному.
export async function* readEvents(body) {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (value) buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const data = chunk.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).join('\n');
      if (data) yield JSON.parse(data);
    }
    if (done) return;
  }
}

// Скриншот → JPEG/PNG в base64, длинная сторона не больше IMAGE_SIDE.
async function encodeImage(file) {
  if (!IMAGE_TYPES.includes(file.type)) throw new Error('Only PNG, JPEG, WebP or GIF images');
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, IMAGE_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  // Скриншоты интерфейса чётче в PNG; если файл большой — JPEG.
  let type = 'image/png';
  let url = canvas.toDataURL(type);
  if (url.length > 1_200_000) { type = 'image/jpeg'; url = canvas.toDataURL(type, 0.85); }
  const blob = await new Promise((r) => canvas.toBlob(r, type, 0.85));
  return { media_type: type, data: url.slice(url.indexOf(',') + 1), preview: URL.createObjectURL(blob) };
}

export function initChat({ api, el, renderMarkdown, context }) {
  let conf = null;
  let history = []; // переписка в формате Claude API
  let pending = []; // скриншоты к следующему вопросу
  let imagesUsed = 0;
  let busy = false;

  const panel = $('chat-panel');
  const log = $('chat-log');
  const input = $('chat-input');
  const form = $('chat-form');
  const files = $('chat-files');
  const attachments = $('chat-attachments');
  const status = $('chat-status');

  const scroll = () => { log.scrollTop = log.scrollHeight; };
  const setStatus = (text) => { status.textContent = text ?? ''; status.hidden = !text; };

  function renderAttachments() {
    attachments.replaceChildren(...pending.map((img, i) => {
      const remove = el('button', { type: 'button', class: 'chat-thumb-remove', 'aria-label': 'Remove image', text: '×' });
      remove.addEventListener('click', () => { URL.revokeObjectURL(img.preview); pending.splice(i, 1); renderAttachments(); });
      return el('span', { class: 'chat-thumb' }, el('img', { src: img.preview, alt: 'Attached image' }), remove);
    }));
    attachments.hidden = !pending.length;
  }

  function renderEmpty() {
    const chips = SUGGESTIONS.map((q) => {
      const b = el('button', { type: 'button', class: 'chat-chip', text: q });
      b.addEventListener('click', () => { input.value = q; input.focus(); });
      return b;
    });
    log.replaceChildren(el('div', { class: 'chat-empty' },
      el('p', { text: 'Ask about the numbers on this page — in English, Russian or Romanian. You can paste or attach a screenshot.' }),
      el('div', { class: 'chat-chips' }, ...chips),
      el('p', { class: 'chat-note', text: 'Answers come from Claude (AI) and use only this dashboard’s data. Check important numbers before acting on them.' })));
  }

  async function addImages(list) {
    for (const file of list) {
      if (imagesUsed + pending.length >= MAX_IMAGES) { setStatus(`Up to ${MAX_IMAGES} images per chat — start a new chat for more.`); break; }
      try { pending.push(await encodeImage(file)); } catch (err) { setStatus(err.message); }
    }
    renderAttachments();
  }

  function bubble(role, ...children) {
    const node = el('div', { class: `chat-msg chat-${role}` }, ...children);
    log.querySelector('.chat-empty')?.remove();
    log.append(node);
    scroll();
    return node;
  }

  async function runTool(block) {
    const route = block.input?.route;
    const params = Object.fromEntries(Object.entries(block.input?.params ?? {}).map(([k, v]) => [k, String(v)]));
    setStatus(`Reading ${route}…`);
    try {
      return { type: 'tool_result', tool_use_id: block.id, content: truncateResult(await api(route, params)) };
    } catch (err) {
      return { type: 'tool_result', tool_use_id: block.id, content: `Error: ${err.message}`, is_error: true };
    }
  }

  // Один запрос к посреднику: текст ответа — в body по мере прихода; итог — сообщение Claude.
  async function request(body) {
    const res = await fetch(conf.url.replace(/\/$/, '') + '/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${conf.token}` },
      body: JSON.stringify({ messages: history }),
      cache: 'no-store',
    });
    if (!res.ok) {
      let e = {};
      try { e = await res.json(); } catch { /* пустой ответ */ }
      throw new Error(e.error === 'bad_request' ? `${ERRORS.bad_request}: ${e.message}` : ERRORS[e.error] ?? `Chat error (${res.status})`);
    }
    let final = null;
    for await (const ev of readEvents(res.body)) {
      if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
        body.text += ev.delta.text;
        body.node.textContent = body.text;
        scroll();
      } else if (ev.type === 'final') {
        final = ev;
      } else if (ev.type === 'error') {
        throw new Error(ev.message || 'Claude API error');
      }
    }
    if (!final) throw new Error('The answer was interrupted — try again');
    return final;
  }

  async function ask(question) {
    if (busy || !question.trim()) return;
    if (history.length >= MAX_MESSAGES) { setStatus('This chat is long — press “New chat” to continue.'); return; }
    busy = true;
    form.classList.add('busy');
    const keep = history.length;
    const images = pending;
    pending = [];
    renderAttachments();
    bubble('user', ...images.map((img) => el('img', { class: 'chat-img', src: img.preview, alt: 'Attached image' })), el('p', { text: question }));
    history.push({ role: 'user', content: [
      ...images.map((img) => ({ type: 'image', source: { type: 'base64', media_type: img.media_type, data: img.data } })),
      { type: 'text', text: `${context()}\n\n${question}` },
    ] });
    const body = { text: '', node: el('div', { class: 'chat-text' }) };
    const answer = bubble('assistant', body.node);
    setStatus('Thinking…');
    try {
      let spend = null;
      let cost = 0;
      for (let round = 0; ; round++) {
        const final = await request(body);
        spend = final.spend;
        cost += final.cost ?? 0;
        history.push({ role: 'assistant', content: final.message.content });
        const tools = final.message.content.filter((b) => b.type === 'tool_use');
        if (final.message.stop_reason === 'pause_turn') continue;
        if (final.message.stop_reason !== 'tool_use' || !tools.length) break;
        if (round + 1 >= MAX_ROUNDS) { body.text += '\n\n_(Stopped: too many data requests for one question — try a narrower question.)_'; break; }
        history.push({ role: 'user', content: await Promise.all(tools.map(runTool)) });
        if (body.text && !body.text.endsWith('\n')) body.text += '\n\n';
        setStatus('Thinking…');
      }
      imagesUsed += images.length;
      body.node.replaceChildren(...renderMarkdown(body.text || '_(No answer)_'));
      answer.append(el('div', { class: 'chat-cost', text: `Cost of this answer: $${cost.toFixed(3)}` }));
      if (spend) $('chat-spend').textContent = `AI budget this month: $${spend.month.toFixed(2)} of $${spend.monthly}`;
      setStatus('');
    } catch (err) {
      history.length = keep; // вопрос можно задать ещё раз
      answer.remove();
      bubble('error', el('p', { text: err.message }));
      input.value = question;
      pending = images;
      renderAttachments();
      setStatus('');
    } finally {
      busy = false;
      form.classList.remove('busy');
      scroll();
    }
  }

  function reset() {
    if (busy) return;
    for (const img of pending) URL.revokeObjectURL(img.preview);
    history = [];
    pending = [];
    imagesUsed = 0;
    renderAttachments();
    setStatus('');
    renderEmpty();
  }

  const open = (on) => {
    panel.hidden = !on;
    $('chat-open').setAttribute('aria-expanded', String(on));
    if (on) input.focus();
  };

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const q = input.value;
    input.value = '';
    ask(q);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); }
  });
  input.addEventListener('paste', (e) => {
    const imgs = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/'));
    if (imgs.length) { e.preventDefault(); addImages(imgs); }
  });
  panel.addEventListener('dragover', (e) => { e.preventDefault(); panel.classList.add('drop'); });
  panel.addEventListener('dragleave', () => panel.classList.remove('drop'));
  panel.addEventListener('drop', (e) => {
    e.preventDefault();
    panel.classList.remove('drop');
    addImages([...(e.dataTransfer?.files ?? [])].filter((f) => f.type.startsWith('image/')));
  });
  $('chat-attach').addEventListener('click', () => files.click());
  files.addEventListener('change', () => { addImages([...files.files]); files.value = ''; });
  $('chat-new').addEventListener('click', reset);
  $('chat-close').addEventListener('click', () => open(false));
  $('chat-open').addEventListener('click', () => open(panel.hidden));
  panel.addEventListener('keydown', (e) => { if (e.key === 'Escape') open(false); });

  api('/api/chat').then((c) => {
    if (!c?.available) return;
    conf = c;
    renderEmpty();
    $('chat-open').hidden = false;
  }).catch(() => { /* чат не настроен */ });
}
