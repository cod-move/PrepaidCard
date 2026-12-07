// Mock issuer secure iframe. Mirrors Airwallex's contract: token in the URL fragment, status reported to the
// parent with postMessage({ type: `${cardId}:details:<mounted|loading|loaded|error|resize>` }).
const card = new URLSearchParams(location.search).get('card') ?? '';
const post = (what, extra = {}) => window.parent.postMessage({ type: `${card}:details:${what}`, ...extra }, location.origin);

post('mounted');
let token = '';
try {
  token = JSON.parse(decodeURIComponent(location.hash.slice(1))).token ?? '';
} catch {
  post('error', { error: 'unable_to_parse_hash' });
}
// Drop the token from the address so it is not kept in history.
history.replaceState(null, '', location.pathname + location.search);

if (token) {
  post('loading');
  try {
    const res = await fetch('/dev/mock-pci/details', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, card }),
    });
    if (!res.ok) throw new Error(String(res.status));
    const d = await res.json();
    const exp = `${String(d.expiryMonth).padStart(2, '0')}/${String(d.expiryYear).slice(-2)}`;
    const values = { pan: d.pan.replace(/(\d{4})(?=\d)/g, '$1 '), exp, cvv: d.cvv };
    const copy = { pan: d.pan, exp, cvv: d.cvv };
    for (const [k, v] of Object.entries(values)) document.getElementById(k).textContent = v;
    document.querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(copy[b.dataset.copy]);
        b.textContent = '已复制';
        setTimeout(() => { b.textContent = '复制'; }, 1500);
      } catch { b.textContent = '复制失败'; }
    }));
    document.getElementById('details').hidden = false;
    post('loaded');
    post('resize', { height: document.documentElement.scrollHeight });
  } catch {
    post('error', { error: 'cannot_retrieve_details' });
  }
}
